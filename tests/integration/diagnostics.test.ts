import type { TestContext } from 'node:test'
import type { OwnedBrowser, OwnedPage, SessionIdentity } from '../../src/driver/contract.ts'
import type { DiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import type { ConsoleRecord, DiagnosticLine, DiagnosticRecord, DiagnosticsSummary, NetworkRequestRecord, RuntimeErrorRecord } from '../../src/protocol/diagnostics.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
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
import { runFilesWith } from '../../src/runner/run.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { quickTimeouts } from '../support/run-harness.ts'
import { browserPath } from '../support/test-browser.ts'
import { assertOk, goto, launch, observeUntil, openApp, openPage, processesUsing, profileOf, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, finishRun, hostScript, runCli, runHost, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'

// Console, runtime error and network capture on real Chrome, through `retest run` and below it through
// `AttemptDiagnostics`: every record kind, redirect correlation, declared scope, secret redaction (including
// late-learned inbox values), strict and required policies, limits, cancellation, isolation, renderer crash,
// empty error responses, and interruption during page opening or collection. Cross-engine verification for
// Firefox and WebKit lives in diagnostics-engines.test.ts.

const mainTest = `import { expect, test } from '@rehearsal-labs/retest'

test('emits every record', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page).toHaveTitle('Diagnostics')
})
`

async function project(t: TestContext, files: Readonly<Record<string, string>>, diagnostics?: string): Promise<{ root: string; url: string }> {
  const app = await openApp(t)
  const block = diagnostics === undefined ? '' : `, diagnostics: ${diagnostics}`
  const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }${block} }`), ...files })
  return { root, url: app.url }
}

/** Every line of a test's artifacts, read and checked against the diagnostics schema. */
function artifactLines(run: FinishedRun, result: TestResult): DiagnosticLine[] {
  return (result.diagnostics ?? []).flatMap((summary) => {
    assert.ok(summary.path !== undefined, `${summary.sessionId} names its artifact`)
    const reading = parseArtifact(readFileSync(join(run.output, summary.path), 'utf8'), summary.path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.lines
  })
}

function records(lines: readonly DiagnosticLine[]): DiagnosticRecord[] {
  return lines.filter((line): line is DiagnosticRecord => line.type !== 'capture.started' && line.type !== 'capture.finished')
}

function consoleNamed(lines: readonly DiagnosticLine[], text: string): ConsoleRecord {
  const found = records(lines).find((line): line is ConsoleRecord => line.type === 'console' && line.text.text.includes(text))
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

function lifecycle(lines: readonly DiagnosticLine[], requestId: string): string[] {
  return records(lines).flatMap((line) => ('requestId' in line && line.type !== 'console' && line.requestId === requestId ? [line.type] : []))
}

function whyFailed(run: FinishedRun): string {
  const result = run.result
  const tests = (result?.files ?? []).flatMap((file) => file.tests).filter((each) => each.status !== 'passed' && each.status !== 'skipped')
  return JSON.stringify({
    tests: tests.map((each) => ({ name: each.name, status: each.status, failure: each.failure, cleanupFailures: each.cleanupFailures, ending: each.ending })),
    files: (result?.files ?? []).flatMap((file) => (file.failure === undefined ? [] : [{ file: file.file, failure: file.failure }])),
    run: result?.failure,
    stderr: run.stderr,
    stdout: run.stdout.slice(-4000),
  })
}

function onlySummary(result: TestResult): DiagnosticsSummary {
  assert.equal(result.diagnostics?.length, 1, 'the test has one session')
  const [summary] = result.diagnostics ?? []
  assert.ok(summary !== undefined)
  return summary
}

/** Renders the human and agent reports from a finished run's recorded events and result. */
function renderReports(run: FinishedRun): { human: string; agent: string } {
  assert.ok(run.result !== undefined)
  let human = ''
  const humanWriter = { write: (text: string): void => { human += text } }
  const humanReporter = createHumanReporter({ stdout: humanWriter, stderr: humanWriter, color: false, runFolder: run.output })
  for (const event of run.events) humanReporter.onEvent(event)
  humanReporter.onRunEnd(run.result)
  let agent = ''
  const agentReporter = createAgentReporter({ stdout: { write: (text: string): void => { agent += text } }, runFolder: run.output })
  for (const event of run.events) agentReporter.onEvent(event)
  agentReporter.onRunEnd(run.result)
  return { human, agent }
}

test('a run stopped while its web page opens records an interrupted test with unavailable diagnostics', async (t) => {
  const root = await writeProject(t, { 'tests/stop.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'
test('never reaches its body', () => expect(1).toBe(1))
` })
  const controller = new AbortController()
  const release = Promise.withResolvers<void>()
  const reason = { class: 'interrupted', message: 'Stopped while the web page opened.' } as const
  let opened = 0
  const { launch: launchFake, browsers } = fakeLauncher({ holdOpening: () => {
    opened++
    controller.abort(reason)
    release.resolve()
    return release.promise
  } })
  const output = join(root, 'run')
  const result = await runFilesWith({ files: ['tests/stop.retest.ts'], rootDir: root, outputDir: output,
    apps: { kind: 'browser', browserPath: '/fake/chromium' }, timeouts: quickTimeouts,
    diagnostics: { requireComplete: true }, signal: controller.signal, headless: true, workers: 1,
  }, [], launchFake)
  assert.equal(opened, 1, 'the stop happened inside page opening')
  assert.equal(result.exitCode, 130)
  const [file] = result.files
  const [stopped] = file?.tests ?? []
  assert.equal(file?.tests.length, 1)
  assert.deepEqual([stopped?.name, stopped?.status, stopped?.failure], ['never reaches its body', 'error', reason])
  const summary = { app: 'page', sessionId: `${stopped?.attemptId}:page`, console: { state: 'unavailable', reason: 'the run was interrupted before capture started' }, network: { state: 'unavailable', reason: 'the run was interrupted before capture started' } }
  assert.deepEqual(stopped?.diagnostics, [summary])
  assert.equal(browsers.every((browser) => !browser.connected), true)
  const written = readRunFolder(output)
  assert.deepEqual(written.result, result, 'the persisted interruption matches what the runner returned')
  assert.deepEqual(eventsOf(written.events, 'diagnostics.started'), [])
  const finished = eventsOf(written.events, 'diagnostics.finished')
  assert.equal(finished.length, 1)
  assert.deepEqual(finished.map((event) => ({ testId: event.testId, attemptId: event.attemptId, session: event.session, sessionId: event.sessionId, diagnostics: event.diagnostics })), [{ testId: stopped?.testId, attemptId: stopped?.attemptId, session: 'page', sessionId: summary.sessionId, diagnostics: summary }])
})

test('a run stopped during collection lists no tests from the unfinished module and records the interruption', async (t) => {
  const root = await writeProject(t, {})
  const marker = join(root, 'collection-entered')
  await writeFile(join(root, 'stop.retest.ts'), `import { expect, test } from '@rehearsal-labs/retest'
import { writeFileSync } from 'node:fs'
test('declared before the pause', () => expect(1).toBe(1))
writeFileSync(${JSON.stringify(marker)}, 'ready')
await new Promise<void>(() => {})
`)
  const controller = new AbortController()
  const reason = { class: 'interrupted', message: 'Stopped during collection.' } as const
  const { launch: launchFake, browsers } = fakeLauncher()
  const output = join(root, 'run')
  let settled = false
  const running = runFilesWith({ files: ['stop.retest.ts'], rootDir: root, outputDir: output,
    apps: { kind: 'browser', browserPath: '/fake/chromium' }, timeouts: quickTimeouts,
    signal: controller.signal, headless: true, workers: 1,
  }, [], launchFake).finally(() => { settled = true })
  try {
    const bound = performance.now() + quickTimeouts.collection
    while (!existsSync(marker)) {
      assert.ok(!settled && performance.now() < bound, 'the module reached its collection pause before the run ended')
      await delay(5)
    }
    assert.equal(settled, false, 'collection had not completed when the stop was sent')
  } finally {
    controller.abort(reason)
    await running
  }
  const result = await running
  assert.deepEqual([result.status, result.exitCode, result.failure], ['interrupted', 130, reason])
  assert.equal(result.files.length, 1)
  assert.deepEqual(result.files[0]?.tests, [], 'an unfinished module supplied no trustworthy collected test list')
  assert.deepEqual(result.files[0]?.failure, reason)
  assert.deepEqual(browsers, [], 'collection stopped before any browser launched')
  const written = readRunFolder(output)
  assert.deepEqual(written.result, result)
  assert.deepEqual(eventsOf(written.events, 'test.started'), [])
  assert.deepEqual(eventsOf(written.events, 'test.finished'), [])
})

test('every record kind, quiet pages, service workers, cross-origin travel, reports and inspect', async (t) => {
  const app = await openApp(t)
  const port = new URL(app.url).port
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/suite.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('emits every record', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page).toHaveTitle('Diagnostics')
})

test('stays quiet', async ({ page }) => {
  await page.goto('/diagnostics/quiet')
  await expect(page.getByTestId('quiet')).toBeVisible()
})

test('reads a page the worker answered', async ({ page }) => {
  await page.goto('/diagnostics/worker-scope/register')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.goto('/diagnostics/worker-scope/page')
  await expect(page.getByTestId('answer')).toHaveText('${DIAGNOSTICS_WORDS.workerPage}')
})

test('travels', async ({ page }) => {
  await page.goto('/diagnostics/marker/alpha')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.goto('http://localhost:${port}/diagnostics/marker/bravo')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.goto('http://127.0.0.1:${port}/diagnostics/marker/charlie')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`,
  })
  const run = await runProject(t, root, { args: ['--workers', '1'] })
  assert.equal(run.exit.code, 0, whyFailed(run))
  const url = app.url

  // Main diagnostics page: every console level, frames, workers, runtime errors, HTTP/transport/redirect/pending network.
  const result = testNamed(run, 'emits every record')
  const summary = onlySummary(result)
  assert.equal(summary.app, 'web')
  assert.equal(summary.sessionId, `${result.attemptId}:web`)
  assert.equal(summary.console.state, 'complete', JSON.stringify(summary.console))
  assert.equal(summary.network.state, 'complete', JSON.stringify(summary.network))
  assert.deepEqual(summary.scope?.console.notCovered, ['shared_workers'])
  assert.deepEqual(summary.scope?.network.notCovered, ['shared_workers'])
  const lines = artifactLines(run, result)
  assert.equal(lines[0]?.type, 'capture.started')
  assert.equal(lines.at(-1)?.type, 'capture.finished')

  for (const [word, consoleType, level] of [
    [DIAGNOSTICS_WORDS.log, 'log', 'info'],
    [DIAGNOSTICS_WORDS.debug, 'debug', 'debug'],
    [DIAGNOSTICS_WORDS.info, 'info', 'info'],
    [DIAGNOSTICS_WORDS.warning, 'warning', 'warning'],
    [DIAGNOSTICS_WORDS.error, 'error', 'error'],
  ] as const) {
    const record = consoleNamed(lines, word)
    assert.deepEqual([record.consoleType, record.level, record.origin, record.frame], [consoleType, level, 'page', 'main'], word)
    assert.equal(record.url, `${url}/diagnostics`)
    assert.ok((record.line ?? 0) >= 1 && (record.column ?? 0) >= 1, 'a line and a column from 1')
  }
  assert.equal(consoleNamed(lines, DIAGNOSTICS_WORDS.log).text.text, `${DIAGNOSTICS_WORDS.log} 42 {saved: true, title: Release checklist} [1, 2, 3]`)
  for (const consoleType of ['table', 'count', 'assert', 'trace', 'dir']) {
    assert.ok(records(lines).some((line) => line.type === 'console' && line.consoleType === consoleType), `a ${consoleType} record keeps its type`)
  }
  assert.equal(records(lines).find((line): line is ConsoleRecord => line.type === 'console' && line.consoleType === 'dir')?.text.text, '{danger: undefined}', 'the getter is shown, not called')

  assert.equal(consoleNamed(lines, DIAGNOSTICS_WORDS.frame).frame, 'child')
  assert.equal(consoleNamed(lines, DIAGNOSTICS_WORDS.worker).origin, 'worker')
  assert.equal(consoleNamed(lines, `${DIAGNOSTICS_WORDS.workerFetched} 200`).origin, 'page', 'the worker did fetch')
  assert.equal(records(lines).some((line) => line.type === 'console' && line.text.text.includes(DIAGNOSTICS_WORDS.remoteFrame)), true)
  const dataRequests = records(lines).filter((line): line is NetworkRequestRecord => line.type === 'network.request' && line.url.startsWith(`${url}/diagnostics/data`))
  assert.equal(dataRequests.length, 4, 'the page, its own frame, the redirect and the worker fetched data; the other site is another address')

  const errors = records(lines).filter((line): line is RuntimeErrorRecord => line.type === 'runtime_error')
  const uncaught = errors.find((error) => error.message.text.includes(DIAGNOSTICS_WORDS.uncaught))
  assert.ok(uncaught !== undefined)
  assert.equal(uncaught.kind, 'uncaught')
  assert.equal(uncaught.message.text, `Error: ${DIAGNOSTICS_WORDS.uncaught}`)
  assert.equal(uncaught.stack[0]?.function, 'throwFromScript')
  assert.equal(uncaught.stack[0]?.url, `${url}/diagnostics/thrower.js?…`)
  assert.ok(errors.some((error) => error.kind === 'uncaught' && error.message.text.includes(DIAGNOSTICS_WORDS.rejection)))

  for (const [path, status] of [['/diagnostics/missing', 404], ['/diagnostics/broken', 500]] as const) {
    const request = requestTo(lines, path)
    assert.deepEqual(lifecycle(lines, request.requestId), ['network.request', 'network.response', 'network.finished'], path)
    const response = records(lines).find((line) => line.type === 'network.response' && line.requestId === request.requestId)
    assert.equal(response?.type === 'network.response' ? response.status : undefined, status)
  }
  const refused = requestTo(lines, '/diagnostics/refused')
  assert.deepEqual(lifecycle(lines, refused.requestId), ['network.request', 'network.failed'])
  const failure = records(lines).find((line) => line.type === 'network.failed' && line.requestId === refused.requestId)
  assert.equal(failure?.type === 'network.failed' ? failure.reason : undefined, 'net::ERR_CONNECTION_REFUSED')
  assert.equal(failure?.type === 'network.failed' ? failure.canceled : undefined, undefined, 'a refused connection is not a cancellation')

  const data = requestTo(lines, '/diagnostics/data')
  assert.equal(data.url, `${url}/diagnostics/data?…`)
  assert.equal(data.method, 'GET')
  assert.equal(data.resourceType, 'Fetch')
  const finished = records(lines).find((line) => line.type === 'network.finished' && line.requestId === data.requestId)
  assert.ok(finished?.type === 'network.finished' && finished.durationMs !== undefined && finished.durationMs > 0, 'a measured duration')
  assert.equal(filesHolding(run.output, OPAQUE_TOKEN).length, 0, 'no file holds the query token')

  const first302 = requestTo(lines, '/diagnostics/redirect/1')
  const firstResponse = records(lines).find((line) => line.type === 'network.response' && line.requestId === first302.requestId)
  assert.ok(firstResponse?.type === 'network.response')
  assert.equal(firstResponse.status, 302)
  const secondHop = records(lines).find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.requestId === firstResponse.redirectedTo)
  assert.ok(secondHop !== undefined, 'the 302 names the next hop')
  assert.equal(secondHop.redirectedFrom, first302.requestId)
  assert.equal(new URL(secondHop.url).pathname, '/diagnostics/redirect/2')
  const secondResponse = records(lines).find((line) => line.type === 'network.response' && line.requestId === secondHop.requestId)
  assert.ok(secondResponse?.type === 'network.response')
  assert.equal(secondResponse.status, 307)
  const finalHop = records(lines).find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.requestId === secondResponse.redirectedTo)
  assert.ok(finalHop !== undefined)
  assert.deepEqual([finalHop.redirectedFrom, finalHop.url], [secondHop.requestId, `${url}/diagnostics/data?…`])
  assert.deepEqual(lifecycle(lines, finalHop.requestId), ['network.request', 'network.response', 'network.finished'])

  const hang = requestTo(lines, '/diagnostics/hang')
  const pending = records(lines).find((line) => line.type === 'network.pending' && line.requestId === hang.requestId)
  assert.ok(pending?.type === 'network.pending')
  assert.equal(pending.reason, 'attempt_ended')
  assert.ok(['responded', 'receiving'].includes(pending.lastState), pending.lastState)

  for (const path of ['/diagnostics/worker.js', '/diagnostics/remote-frame']) {
    const handed = requestTo(lines, path)
    assert.equal(lifecycle(lines, handed.requestId).at(-1), 'network.finished', path)
  }

  assert.ok(summary.network.state === 'complete')
  const pendingUrls = records(lines).flatMap((line) => (line.type === 'network.pending' ? [records(lines).find((request) => request.type === 'network.request' && request.requestId === line.requestId)] : []))
  assert.deepEqual([summary.network.httpErrors, summary.network.transportFailures, summary.network.pending, summary.network.outOfScope], [2, 1, 1, 0], JSON.stringify(pendingUrls))
  assert.ok(summary.console.state === 'complete')
  assert.equal(summary.console.runtimeErrors, 2)
  assert.equal(result.status, 'passed')

  const finishedEvent = eventsOf(run.events, 'diagnostics.finished').filter((event) => event.testId === result.testId)
  assert.deepEqual(finishedEvent.map((event) => event.diagnostics), [summary])
  const startedAt = run.events.findIndex((event) => event.type === 'diagnostics.started' && event.testId === result.testId)
  assert.equal(eventsOf(run.events, 'diagnostics.started').filter((event) => event.testId === result.testId).length, 1)
  const firstNavigation = run.events.findIndex((event) => event.type === 'navigation' && event.testId === result.testId)
  assert.ok(startedAt !== -1 && startedAt < firstNavigation, 'capture started before the first navigation')

  // Quiet page: complete empty console capture, distinct from unavailable.
  const quietSummary = onlySummary(testNamed(run, 'stays quiet'))
  assert.deepEqual(quietSummary.console, { state: 'complete', entries: 0, errors: 0, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: 0 })
  assert.ok(quietSummary.network.state === 'complete' && quietSummary.network.requests === 1, 'only the document')
  assert.ok(quietSummary.path !== undefined && existsSync(join(run.output, quietSummary.path)), 'an artifact with its markers')

  // Service worker: response flags serviceWorker, and worker console is captured as worker origin.
  const workerResult = testNamed(run, 'reads a page the worker answered')
  const workerLines = artifactLines(run, workerResult)
  const workerDoc = requestTo(workerLines, '/diagnostics/worker-scope/page')
  const answered = records(workerLines).find((line) => line.type === 'network.response' && line.requestId === workerDoc.requestId)
  assert.equal(answered?.type === 'network.response' ? answered.serviceWorker : undefined, true)
  const registered = requestTo(workerLines, '/diagnostics/worker-scope/register')
  const fromServer = records(workerLines).find((line) => line.type === 'network.response' && line.requestId === registered.requestId)
  assert.equal(fromServer?.type === 'network.response' ? fromServer.serviceWorker : undefined, false)
  assert.equal(consoleNamed(workerLines, DIAGNOSTICS_WORDS.workerPage).origin, 'page', "the worker's page is the test's page")
  const own = records(workerLines).find((line): line is ConsoleRecord => line.type === 'console' && line.text.text.includes(DIAGNOSTICS_WORDS.serviceWorker))
  assert.equal(own?.origin, 'worker', "the worker's own message is captured as a worker's")
  assert.equal(onlySummary(workerResult).scope?.console.covered.includes('service_workers'), true)

  // Cross-origin navigation and reload keep listening in one artifact.
  const travelResult = testNamed(run, 'travels')
  const travelSummary = onlySummary(travelResult)
  assert.equal(travelSummary.console.state, 'complete')
  assert.equal(travelSummary.network.state, 'complete')
  const travelLines = artifactLines(run, travelResult)
  assert.deepEqual(
    records(travelLines).filter((line): line is ConsoleRecord => line.type === 'console' && line.origin === 'page').map((line) => line.text.text),
    ['marker alpha', 'marker bravo', 'marker charlie', 'marker charlie'],
  )
  const documents = records(travelLines).flatMap((line) => (line.type === 'network.request' && !pathOf(line.url).endsWith('/data') ? [`${new URL(line.url).hostname} ${pathOf(line.url)}`] : []))
  assert.deepEqual(documents, ['127.0.0.1 /diagnostics/marker/alpha', 'localhost /diagnostics/marker/bravo', '127.0.0.1 /diagnostics/marker/charlie', '127.0.0.1 /diagnostics/marker/charlie'])
  for (const marker of ['alpha', 'bravo', 'charlie']) {
    const fetched = requestsTo(travelLines, `/diagnostics/marker/${marker}/data`)
    assert.equal(fetched.length, marker === 'charlie' ? 2 : 1, `${marker}'s fetch`)
    for (const request of fetched) assert.deepEqual(lifecycle(travelLines, request.requestId), ['network.request', 'network.response', 'network.finished'], `${marker}'s fetch finished`)
  }

  // Human and agent reports say how much was captured and where, never what a message said; inspect shows the records.
  const reports = renderReports(run)
  assert.match(reports.human, /Diagnostics +2 runtime errors · 2 console errors · 2 HTTP errors · 1 failed request · .*diagnostics\n/)
  for (const word of Object.values(DIAGNOSTICS_WORDS)) assert.equal(reports.human.includes(word), false, `the human report never prints ${word}`)
  assert.match(reports.agent, /\ndiagnostics: 2 runtime errors, 2 console errors, 2 HTTP errors, 1 failed request; .*diagnostics\n/)
  for (const word of Object.values(DIAGNOSTICS_WORDS)) assert.equal(reports.agent.includes(word), false, `the agent report never prints ${word}`)

  const shown = await runCli(t, ['inspect', run.output, '--test', result.testId], { cwd: root })
  assert.equal(shown.exit.code, 0, shown.stderr)
  assert.match(shown.stdout, /Diagnostics web +console \d+ entries, 2 errors, 1 warning, 2 runtime errors · network \d+ requests, 2 HTTP errors, 1 failed, 1 pending/)
  assert.match(shown.stdout, /console covers top level document, same process frames, out of process frames, dedicated workers, service workers; not shared workers/)
  assert.match(shown.stdout, new RegExp(`warning c\\d+ warning  ${DIAGNOSTICS_WORDS.warning}`))
  assert.match(shown.stdout, /GET +404 .*\/diagnostics\/missing/)
  assert.match(shown.stdout, /GET +failed .*\/diagnostics\/refused {2}net::ERR_CONNECTION_REFUSED/)
  assert.match(shown.stdout, /GET +302 → n\d+ .*\/diagnostics\/redirect\/1/)
  assert.match(shown.stdout, /\/diagnostics\/hang {2}pending, (responded|receiving), attempt ended/)
  assert.match(shown.stdout, /during goto/, 'a record names the action running when it came')
  const json = await runCli(t, ['inspect', run.output, '--test', result.testId, '--json'], { cwd: root })
  const report: unknown = JSON.parse(json.stdout)
  assert.ok(typeof report === 'object' && report !== null && 'diagnostics' in report && Array.isArray(report.diagnostics))
  assert.equal(report.diagnostics.length, 1)
})

const secretValue = 'correct horse "battery\\ staple'
// Long enough that Chrome cuts it in an object's preview, keeping its start and its end.
const longSecret = `long-${'k7Qm2xWp9Lr4Zt8N'.repeat(8)}-${'end'.repeat(3)}`

/** Every run of ten characters of a value: the parts a cut could leave behind. */
function windows(value: string): string[] {
  return Array.from({ length: value.length - 9 }, (_, index) => value.slice(index, index + 10))
}

const secretsTest = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('leaks a secret everywhere a page can', async ({ page }) => {
  await page.goto('/diagnostics/secrets')
  await page.getByTestId('secret').fill(secret('password'))
  await page.getByTestId('token').fill(secret('token'))
  await page.getByTestId('send').click()
  await expect(page.getByTestId('status')).toHaveText('Sent')
})
`

test('a secret the page puts in messages, errors, queries, paths, headers, cookies and stacks reaches no file or report', async (t) => {
  const app = await openApp(t)
  const config = configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { password: env('RETEST_DIAGNOSTICS_SECRET'), token: env('RETEST_DIAGNOSTICS_TOKEN') } }`)
  const secured = await writeProject(t, { 'retest.config.ts': config, 'tests/secrets.retest.ts': secretsTest })
  const env = { RETEST_DIAGNOSTICS_SECRET: secretValue, RETEST_DIAGNOSTICS_TOKEN: longSecret }
  const run = await runProject(t, secured, { env })
  assert.equal(run.exit.code, 0, whyFailed(run))
  const result = testNamed(run, 'leaks a secret everywhere a page can')
  const lines = artifactLines(run, result)
  assert.deepEqual(filesHolding(run.output, secretValue), [], 'no file in the run folder holds the secret, in any form a URL gives it')
  assert.deepEqual(filesHolding(run.output, JSON.stringify(secretValue).slice(1, -1)), [], 'nor in the form JSON escapes it')
  for (const value of [secretValue, longSecret]) {
    const left = windows(value).filter((part) => filesHolding(run.output, part).length > 0)
    assert.deepEqual(left, [], `no part of a ${value.length}-character secret is left`)
  }
  assert.equal(records(lines).some((line) => line.type === 'console' && line.text.text === '(cut)'), true, 'the shortened object is written (cut)')
  assert.equal(consoleNamed(lines, '() => ').text.text, `() => "${'z'.repeat(63)}{{token}}"`)
  assert.deepEqual(filesHolding(run.output, OPAQUE_TOKEN), [], 'no file holds a query value')
  const text = readFileSync(join(run.output, onlySummary(result).path ?? ''), 'utf8')
  for (const header of ['authorization', 'Bearer', 'x-api-key', 'set-cookie', 'cookie']) assert.equal(text.toLowerCase().includes(header.toLowerCase()), false, `the artifact holds no ${header}`)
  assert.equal(consoleNamed(lines, 'the secret is').text.text, 'the secret is {{password}}')
  assert.ok(records(lines).some((line) => line.type === 'runtime_error' && line.message.text === 'Error: uncaught with {{password}}'))
  assert.ok(records(lines).some((line) => line.type === 'console' && line.consoleType === 'error' && line.text.text.startsWith('Error: failed with {{password}}')))
  const echo = records(lines).find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.url.includes('/diagnostics/echo/'))
  assert.equal(echo?.url, `${app.url}/diagnostics/echo/{{password}}`)
  const thrower = records(lines).find((line): line is RuntimeErrorRecord => line.type === 'runtime_error' && line.message.text.includes(DIAGNOSTICS_WORDS.uncaught))
  assert.equal(thrower?.stack[0]?.url, `${app.url}/diagnostics/thrower.js?…`, 'the stack keeps the script, not its query')
  const reports = renderReports(run)
  for (const [label, output] of [['stdout', run.stdout], ['stderr', run.stderr], ['human', reports.human], ['agent', reports.agent]] as const) {
    assert.equal(output.includes(secretValue), false, `the ${label} output never prints the secret`)
  }
})

test('a declared strict policy fails a passing test, preserves an existing failure, respects allow lists and prints no page words', async (t) => {
  const failing = `import { expect, test } from '@rehearsal-labs/retest'

test('fails its own check', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page.getByTestId('status')).toHaveText('Never', { timeout: 1000 })
})
`
  const runtime = await project(t, { 'tests/main.retest.ts': mainTest, 'tests/failing.retest.ts': failing }, '{ strict: { runtimeErrors: true } }')
  const failed = await runProject(t, runtime.root, { args: ['--workers', '1'] })
  assert.equal(failed.exit.code, 1, whyFailed(failed))
  const result = testNamed(failed, 'emits every record')
  assert.equal(result.status, 'failed')
  assert.equal(result.failure?.class, 'host_check_failed')
  assert.match(result.failure?.message ?? '', /^The diagnostics policy failed the test: its pages had 2 runtime errors, and the policy allows none\. Records: \S+:web e1, e2 in diagnostics\/\S+\.jsonl\.$/)
  assert.deepEqual(result.failure?.details, { policy: 'diagnostics.strict', matches: 2 })
  assert.equal(result.assertionCount, 2, 'its own checks passed')
  assert.ok(result.evidence.length === 1, 'a failure screenshot was taken')
  const started = eventsOf(failed.events, 'diagnostics.started').find((event) => event.testId === result.testId)
  assert.deepEqual(started?.policy, { strict: { runtimeErrors: true } }, 'the events record the policy that judged the attempt')

  // A strict policy never replaces the failure a test already had.
  const ownFailure = testNamed(failed, 'fails its own check')
  assert.equal(ownFailure.failure?.class, 'check_failed', 'the test keeps its own failure')
  assert.match(String(ownFailure.failure?.details?.['also'] ?? ''), /^host_check_failed: The diagnostics policy failed the test/)

  // A policy's failure prints counts and ids in the reports, never a word the page wrote.
  const reports = renderReports(failed)
  for (const [label, shown] of [['human', reports.human], ['agent', reports.agent]] as const) {
    for (const word of Object.values(DIAGNOSTICS_WORDS)) assert.equal(shown.includes(word), false, `the ${label} report of a strict failure never prints ${word}`)
    assert.match(shown, /2 runtime errors, and the policy allows none\. Records: /)
  }

  // Only what the allow list leaves counts: the 404 is allowed, the 500 is not.
  const http = await project(t, { 'tests/main.retest.ts': mainTest }, "{ strict: { httpErrors: true, allow: ['/diagnostics/missing'] } }")
  const httpRun = await runProject(t, http.root)
  assert.equal(httpRun.exit.code, 1, whyFailed(httpRun))
  const httpFailure = testNamed(httpRun, 'emits every record').failure
  const named = /Records: \S+:web (n\d+) in /.exec(httpFailure?.message ?? '')?.[1]
  assert.match(httpFailure?.message ?? '', /1 HTTP error response, and the policy allows none\./)
  const httpLines = artifactLines(httpRun, testNamed(httpRun, 'emits every record'))
  assert.equal(named, requestTo(httpLines, '/diagnostics/broken').requestId, 'the failure names the 500 by its id, not the allowed 404')

  // With every match allowed, the test passes.
  const allowed = await project(t, { 'tests/main.retest.ts': mainTest }, "{ strict: { runtimeErrors: true, transportFailures: true, allow: ['thrown from the script', 'rejected with nobody', '/diagnostics/refused'] } }")
  const allowedRun = await runProject(t, allowed.root)
  assert.equal(allowedRun.exit.code, 0, whyFailed(allowedRun))
})

const floodTest = (count: number, size: number, fetches: number, name = 'floods the console', extra = ''): string => `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/diagnostics/flood?count=${count}&size=${size}&fetches=${fetches}${extra}')
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`

test('records over entry, request and byte limits are dropped and counted, and a required capture keeps the test from passing', async (t) => {
  const limits = '{ consoleEntries: 10, requests: 5, consoleBytes: 6000 }'
  const lenient = await project(t, {
    'tests/flood.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('floods the console', async ({ page }) => {
  await page.goto('/diagnostics/flood?count=50&size=20&fetches=30')
  await expect(page.getByTestId('status')).toHaveText('Done')
})

test('hits the byte limit', async ({ page }) => {
  await page.goto('/diagnostics/flood?count=20&size=1000&fetches=0')
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`,
  }, `{ limits: ${limits} }`)
  const passing = await runProject(t, lenient.root, { args: ['--workers', '1'] })
  assert.equal(passing.exit.code, 0, whyFailed(passing))
  const kept = testNamed(passing, 'floods the console')
  const summary = onlySummary(kept)
  assert.ok(summary.console.state === 'partial', JSON.stringify(summary.console))
  assert.equal(summary.console.entries, 10)
  assert.ok(summary.console.dropped >= 40, `dropped ${summary.console.dropped}`)
  assert.match(summary.console.reason, /^\d+ messages over the attempt's limits were dropped$/)
  assert.ok(summary.network.state === 'partial', JSON.stringify(summary.network))
  assert.equal(summary.network.requests, 5)
  assert.ok(summary.network.dropped >= 26)
  const lines = artifactLines(passing, kept)
  assert.equal(records(lines).filter((line) => line.type === 'console').length, 10)
  const requestIds = records(lines).filter((line) => line.type === 'network.request').map((line) => ('requestId' in line ? line.requestId : ''))
  assert.equal(requestIds.length, 5)
  for (const requestId of requestIds) assert.notEqual(lifecycle(lines, requestId).at(-1), 'network.request', `${requestId} keeps its later records`)
  assert.equal(lines.at(-1)?.type, 'capture.finished')

  const byteSummary = onlySummary(testNamed(passing, 'hits the byte limit'))
  assert.ok(byteSummary.console.state === 'partial' && byteSummary.console.dropped > 0 && byteSummary.console.bytes <= 6000 && byteSummary.console.entries < 10, JSON.stringify(byteSummary.console))

  const strict = await project(t, { 'tests/flood.retest.ts': floodTest(50, 20, 30) }, '{ requireComplete: true, limits: { consoleEntries: 10, requests: 5 } }')
  const refused = await runProject(t, strict.root)
  assert.equal(refused.exit.code, 2, whyFailed(refused))
  const result = testNamed(refused, 'floods the console')
  assert.equal(result.status, 'error')
  assert.equal(result.failure?.class, 'reporting_failed')
  assert.match(result.failure?.message ?? '', /^The diagnostics policy requires complete capture, and it was not complete: \S+:web console was partial: .*; \S+:web network was partial/)
})

test('a strict policy whose console capture overflowed before the error says it could not judge, and never passes', async (t) => {
  const { root } = await project(t, { 'tests/flood.retest.ts': floodTest(30, 20, 0, 'floods the console', '&throws=1') }, '{ strict: { runtimeErrors: true }, limits: { consoleEntries: 10 } }')
  const run = await runProject(t, root)
  assert.equal(run.exit.code, 2, whyFailed(run))
  const result = testNamed(run, 'floods the console')
  assert.deepEqual([result.status, result.failure?.class], ['error', 'reporting_failed'])
  assert.match(result.failure?.message ?? '', /^The diagnostics policy could not judge the test: .*:web console was partial: \d+ messages over the attempt's limits were dropped\.$/)
  assert.equal(records(artifactLines(run, result)).some((line) => line.type === 'runtime_error'), false, 'the error itself was dropped at the limit')
})

const markerTest = (names: readonly string[]): string => `import { expect, test } from '@rehearsal-labs/retest'
${names.map((name) => `
test('marks ${name}', async ({ page }) => {
  await page.goto('/diagnostics/marker/${name}')
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`).join('')}`

function assertOwnMarker(run: FinishedRun, result: TestResult, marker: string): void {
  const lines = artifactLines(run, result)
  const texts = records(lines).flatMap((line) => (line.type === 'console' ? [line.text.text] : []))
  const paths = records(lines).flatMap((line) => (line.type === 'network.request' ? [new URL(line.url).pathname] : []))
  assert.deepEqual(texts, [`marker ${marker}`], `${result.name} holds only its own message`)
  assert.deepEqual(paths, [`/diagnostics/marker/${marker}`, `/diagnostics/marker/${marker}/data`], `${result.name} holds only its own requests`)
  assert.ok(records(lines).every((line) => line.attemptId === result.attemptId && line.sessionId === `${result.attemptId}:web`))
}

test('two files at once in one browser, each test after another in its pool, keep every record with its own attempt', async (t) => {
  const { root } = await project(t, { 'tests/a.retest.ts': markerTest(['alpha', 'bravo', 'charlie']), 'tests/b.retest.ts': markerTest(['delta', 'echo', 'foxtrot']) })
  const run = await runProject(t, root, { args: ['--workers', '2', '--browsers', '1'] })
  assert.equal(run.exit.code, 0, whyFailed(run))
  assert.equal(eventsOf(run.events, 'browser.started').length, 1, 'one browser served both files')
  for (const marker of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']) assertOwnMarker(run, testNamed(run, `marks ${marker}`), marker)
})

test('two apps of one test keep their own records, and an oversized message is cut with its original length kept', async (t) => {
  const app = await openApp(t)
  const base = JSON.stringify(app.url)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { owner: chrome({ baseUrl: ${base} }), member: chrome({ baseUrl: ${base} }) } }`),
    'tests/two.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('two apps at once', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await owner.goto('/diagnostics/marker/alpha')
  await member.goto('/diagnostics/marker/bravo')
  await expect(owner.getByTestId('status')).toHaveText('Done')
  await expect(member.getByTestId('status')).toHaveText('Done')
})

test('cuts an oversized message', { apps: ['owner'] }, async ({ owner }) => {
  await owner.goto('/diagnostics/flood?count=1&size=20000&fetches=0')
  await expect(owner.getByTestId('status')).toHaveText('Done')
})
`,
  })
  const run = await runProject(t, root, { args: ['--workers', '1'] })
  assert.equal(run.exit.code, 0, whyFailed(run))
  const result = testNamed(run, 'two apps at once')
  assert.deepEqual(result.diagnostics?.map((summary) => [summary.app, summary.sessionId]), [['owner', `${result.attemptId}:owner`], ['member', `${result.attemptId}:member`]])
  for (const [name, marker] of [['owner', 'alpha'], ['member', 'bravo']] as const) {
    const summary = result.diagnostics?.find((entry) => entry.app === name)
    assert.ok(summary?.path === `diagnostics/two-apps-at-once-${result.attemptId}-${name}.jsonl`, summary?.path)
    const reading = parseArtifact(readFileSync(join(run.output, summary.path), 'utf8'), summary.path)
    assert.ok(reading.ok)
    const texts = records(reading.lines).flatMap((line) => (line.type === 'console' ? [line.text.text] : []))
    assert.deepEqual(texts, [`marker ${marker}`], `${name} holds only its own page's message`)
    assert.ok(records(reading.lines).every((line) => line.app === name))
  }

  const cut = testNamed(run, 'cuts an oversized message')
  const message = records(artifactLines(run, cut)).find((line): line is ConsoleRecord => line.type === 'console')
  assert.deepEqual([message?.text.truncated, message?.text.length, message?.text.text.length], [true, 20_000, 4096])
  const cutSummary = onlySummary(cut)
  assert.ok(cutSummary.console.state === 'complete' && cutSummary.console.truncated === 1)
})

test('a run stopped while a request hangs keeps what it captured, marks the request interrupted, and exits 130', async (t) => {
  const { root } = await project(t, {
    'tests/pending.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('waits on a request that never ends', async ({ page }) => {
  await page.goto('/diagnostics/pending')
  await expect(page.getByTestId('status')).toHaveText('Never')
})
`,
  })
  const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ assertion: 20_000, test: 30_000 }) })
  await started.retest.waitForEvent('observation')
  started.retest.signal('SIGINT')
  const run = await finishRun(started)
  assert.equal(run.exit.code, 130, whyFailed(run))
  const result = testNamed(run, 'waits on a request that never ends')
  assert.equal(result.failure?.class, 'interrupted')
  const summary = onlySummary(result)
  assert.equal(summary.console.state, 'complete')
  const lines = artifactLines(run, result)
  assert.equal(consoleNamed(lines, 'waiting for the hanging request').origin, 'page')
  const hang = requestTo(lines, '/diagnostics/hang')
  const pending = records(lines).find((line) => line.type === 'network.pending' && line.requestId === hang.requestId)
  assert.equal(pending?.type === 'network.pending' ? pending.reason : undefined, 'run_interrupted')
  assert.equal(lines.at(-1)?.type, 'capture.finished')
})

test('capture turned off records nothing, writes no artifact, and every result says it was disabled', async (t) => {
  const { root } = await project(t, { 'tests/main.retest.ts': mainTest }, '{ capture: false }')
  const run = await runProject(t, root)
  assert.equal(run.exit.code, 0, whyFailed(run))
  const summary = onlySummary(testNamed(run, 'emits every record'))
  assert.deepEqual([summary.console, summary.network, summary.path], [{ state: 'disabled' }, { state: 'disabled' }, undefined])
  assert.equal(existsSync(join(run.output, 'diagnostics')), false)
  assert.equal(eventsOf(run.events, 'diagnostics.started').length, 0)
})

// Late-learned values: a code read from an inbox in a later test is retroactively redacted from an earlier test's artifact.

const lateFile = 'tests/late.retest.ts'
const lateTests = `import { expect, inbox, test } from '@rehearsal-labs/retest'

test('the page prints a code nobody has read yet', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Peek' }).click()
  await expect(page.getByTestId('peeked')).toHaveText('printed')
})

test('a later test reads the code from the inbox', async () => {
  const message = await inbox('owner').latest({ subject: 'code' })
  expect(message.text).toBe('Your code is {{code}}')
})
`
const peekPage = `<!doctype html><meta charset="utf-8"><title>Peek</title><button type="button">Peek</button><p data-testid="peeked"></p>
<script>
document.querySelector('button').addEventListener('click', async () => {
  console.log('the code is ' + await (await fetch('/peek')).text())
  document.querySelector('[data-testid="peeked"]').textContent = 'printed'
})
</script>`

async function startLateApp(t: TestContext, code: string): Promise<string> {
  const outbox = (): string => JSON.stringify([{ subject: 'Your code', from: 'noreply@tasks.test', text: `Your code is ${code}`, codes: [code], links: [], receivedAt: Date.now() }])
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    const [type, body] = path === '/peek' ? ['text/plain', code] : path === '/outbox' ? ['application/json', outbox()] : ['text/html; charset=utf-8', peekPage]
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    response.end(body)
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

test('a code learned in the last test is gone from the diagnostics the first test wrote', async (t) => {
  const code = String(randomInt(10_000_000, 100_000_000))
  const url = await startLateApp(t, code)
  // The later test checks the inbox's message, not a page, so it passes with R2's warning, and the config is not strict.
  const config = `{
  strict: false,
  apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(url)} }) },
  inboxes: { owner: async ({ signal }) => (await fetch(${JSON.stringify(`${url}/outbox`)}, { signal })).json() },
}`
  const host = hostScript({ config, files: [lateFile] }).replace('import { chrome, defineConfig, firefox, webkit }', 'import { chromium, defineConfig }')
  assert.ok(host.includes('import { chromium, defineConfig }'), 'the host imports the target it names')
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': host, [lateFile]: lateTests })
  const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'] })

  assert.equal(run.exit.code, 0, run.stderr)
  const printed = testNamed(run, 'the page prints a code nobody has read yet')
  const reader = testNamed(run, 'a later test reads the code from the inbox')
  assert.deepEqual([printed.status, reader.status], ['passed', 'passed'])
  const path = printed.diagnostics?.[0]?.path
  assert.ok(path !== undefined, 'the first test wrote a diagnostics artifact')
  const reading = parseArtifact(readFileSync(join(run.output, path), 'utf8'), path)
  assert.ok(reading.ok)
  const messages = reading.lines.flatMap((line) => (line.type === 'console' ? [line.text.text] : []))
  assert.deepEqual(messages, ['the code is {{code}}'], 'the code the page printed was hidden once the run had learned it')
  assert.deepEqual(filesHolding(run.output, code), [], 'no file in the run folder holds the code')
})

// Collector below the runner, on real Chrome through `AttemptDiagnostics`.

type Written = { path: string; text: string }

function attempt(attemptId: string, options: { redactor?: Redactor; policy?: DiagnosticsPolicy } = {}): { diagnostics: AttemptDiagnostics; written: Written[]; events: EventBody[] } {
  const written: Written[] = []
  const events: EventBody[] = []
  const diagnostics = new AttemptDiagnostics({
    policy: options.policy ?? defaultDiagnosticsPolicy,
    redactor: options.redactor ?? new Redactor(),
    writeArtifact: (path, bytes) => void written.push({ path, text: Buffer.from(bytes).toString('utf8') }),
    emit: (body) => void events.push(body),
    testId: 'tests/collector.retest.ts > collects',
    attemptId,
    variant: undefined,
    named: false,
  })
  return { diagnostics, written, events }
}

function session(attemptId: string, browser: OwnedBrowser): SessionIdentity {
  return {
    sessionId: `${attemptId}:page`,
    owner: { runId: 'run', testId: 'tests/collector.retest.ts > collects', attemptId, app: 'page' },
    runtime: { kind: 'web', engine: 'chromium', product: browser.product, version: browser.version, executablePath: browser.executablePath, processIds: [browser.pid] },
  }
}

function recordsOf(written: readonly Written[]): DiagnosticRecord[] {
  return written.flatMap(({ path, text }) => {
    const reading = parseArtifact(text, path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.lines.filter((line): line is DiagnosticRecord => line.type !== 'capture.started' && line.type !== 'capture.finished')
  })
}

function onlyAttemptSummary(summaries: readonly DiagnosticsSummary[]): DiagnosticsSummary {
  assert.equal(summaries.length, 1)
  const [summary] = summaries
  assert.ok(summary !== undefined)
  return summary
}

async function startOn(page: OwnedPage, browser: OwnedBrowser, attemptId: string, policy?: DiagnosticsPolicy): Promise<ReturnType<typeof attempt>> {
  const started = attempt(attemptId, policy === undefined ? {} : { policy })
  await started.diagnostics.start([{ app: 'page', page, session: session(attemptId, browser) }], setupMs)
  assert.deepEqual(started.events.map((event) => event.type), ['diagnostics.started'])
  return started
}

test('collector on a real browser: closed page unavailable, ended silence, two contexts isolated, and empty HTTP errors', async (outer) => {
  const app = await openApp(outer)
  const browser = await launch(outer)

  await outer.test('a capture on a page that is already closed is unavailable on both kinds with the reason', async (t) => {
    const page = await openPage(t, browser, app.url)
    await page.dispose(2000)
    const { diagnostics, written, events } = attempt('closed')
    await diagnostics.start([{ app: 'page', page, session: session('closed', browser) }], 2000)
    const summary = onlyAttemptSummary(diagnostics.finish('attempt_ended').summaries)
    assert.equal(summary.console.state, 'unavailable')
    assert.match(summary.console.state === 'unavailable' ? summary.console.reason : '', /^Retest could not start capture: ./)
    assert.deepEqual(summary.network, summary.console)
    assert.equal(summary.path, undefined)
    assert.deepEqual(written, [])
    assert.deepEqual(events.map((event) => event.type), ['diagnostics.finished'])
  })

  await outer.test('a capture that ended hears nothing more, though the page goes on', async (t) => {
    const page = await openPage(t, browser, app.url)
    const { diagnostics, written } = await startOn(page, browser, 'stopped')
    assertOk(await goto(page, '/diagnostics/marker/alpha'))
    await observeUntil(page, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done')
    const before = diagnostics.finish('attempt_ended')
    assertOk(await goto(page, '/diagnostics/marker/bravo'))
    await observeUntil(page, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done')
    assert.deepEqual(diagnostics.finish('attempt_ended'), before, 'a second ending changes nothing')
    assert.equal(written.length, 1)
    const texts = recordsOf(written).flatMap((record) => (record.type === 'console' ? [record.text.text] : []))
    assert.deepEqual(texts, ['marker alpha'], 'nothing from the page after the capture ended')
  })

  await outer.test('two contexts of one browser at once each keep only their own records', async (t) => {
    const first = await openPage(t, browser, app.url)
    const second = await openPage(t, browser, app.url)
    const one = await startOn(first, browser, 'first')
    const two = await startOn(second, browser, 'second')
    await Promise.all([goto(first, '/diagnostics/marker/charlie'), goto(second, '/diagnostics/marker/delta')])
    await Promise.all([
      observeUntil(first, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done'),
      observeUntil(second, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done'),
    ])
    for (const [started, marker] of [[one, 'charlie'], [two, 'delta']] as const) {
      started.diagnostics.finish('attempt_ended')
      const kept = recordsOf(started.written)
      assert.deepEqual(kept.flatMap((record) => (record.type === 'console' ? [record.text.text] : [])), [`marker ${marker}`])
      assert.deepEqual(kept.flatMap((record) => (record.type === 'network.request' ? [new URL(record.url).pathname] : [])), [`/diagnostics/marker/${marker}`, `/diagnostics/marker/${marker}/data`])
    }
  })

  await outer.test("an error answer with no body is one HTTP error, never a transport failure too, and Chrome's error page is out of scope", async (t) => {
    for (const status of [404, 500]) {
      const page = await openPage(t, browser, app.url)
      const strict: DiagnosticsPolicy = { ...defaultDiagnosticsPolicy, strict: { runtimeErrors: false, consoleErrors: false, transportFailures: true, httpErrors: false, allow: [] } }
      const { diagnostics, written } = await startOn(page, browser, `empty${status}`, strict)
      const opened = await goto(page, `/diagnostics/empty-${status}`)
      assert.equal(opened.ok ? undefined : opened.failure.details?.['errorText'], 'net::ERR_HTTP_RESPONSE_CODE_FAILURE')
      await delay(300)
      const { summaries, failure } = diagnostics.finish('attempt_ended')
      assert.equal(failure, undefined, 'a strict transport rule does not fail on a status')
      const summary = onlyAttemptSummary(summaries)
      assert.ok(summary.network.state === 'complete', JSON.stringify(summary.network))
      assert.deepEqual([summary.network.httpErrors, summary.network.transportFailures], [1, 0])
      const kept = recordsOf(written)
      const document = kept.find((record) => record.type === 'network.request' && record.url.endsWith(`/diagnostics/empty-${status}`))
      assert.ok(document?.type === 'network.request')
      const ended = kept.filter((record) => 'requestId' in record && record.type !== 'console' && record.requestId === document.requestId).map((record) => record.type)
      assert.deepEqual(ended, ['network.request', 'network.response', 'network.failed'], 'the failure is still recorded, as Chrome reported it')
      const errorPage = kept.filter((record): record is NetworkRequestRecord => record.type === 'network.request' && record.url.startsWith('data:'))
      assert.deepEqual(errorPage, [], 'no data: address is a request')
    }
  })
})

test('a page whose renderer crashes leaves a partial capture that keeps what came before, with open requests marked', async (t) => {
  const app = await openApp(t)
  const browser = await launch(t)
  const page = await openPage(t, browser, app.url)
  const { diagnostics, written } = await startOn(page, browser, 'crashing')
  assertOk(await goto(page, '/diagnostics/pending'))
  await observeUntil(page, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Waiting')
  await delay(200)
  const renderers = (await processesUsing(await profileOf(browser.pid))).filter((line) => line.includes('--type=renderer')).map((line) => Number(line.trim().split(/\s+/)[0]))
  assert.ok(renderers.length > 0, 'the page has a renderer process')
  for (const pid of renderers) process.kill(pid, 'SIGKILL')
  const read = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'status' } }, 10_000)
  assert.equal(read.ok ? undefined : read.failure.class, 'session_lost')
  const { summaries, failure } = diagnostics.finish('attempt_ended')
  assert.equal(failure, undefined, 'no policy was declared')
  const summary = onlyAttemptSummary(summaries)
  assert.ok(summary.console.state === 'partial', JSON.stringify(summary.console))
  assert.match(summary.console.reason, /^the page crashed at \S+, and nothing after it was captured$/)
  assert.ok(summary.network.state === 'partial')
  const kept = recordsOf(written)
  assert.ok(kept.some((record) => record.type === 'console' && record.text.text === 'waiting for the hanging request'), 'what came before the crash is kept')
  const hang = kept.find((record) => record.type === 'network.request' && record.url.endsWith('/diagnostics/hang'))
  assert.ok(hang?.type === 'network.request')
  const pending = kept.find((record) => record.type === 'network.pending' && record.requestId === hang.requestId)
  assert.equal(pending?.type === 'network.pending' ? pending.reason : undefined, 'page_crashed')
})
