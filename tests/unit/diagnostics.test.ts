import type { DiagnosticCollection, DiagnosticSink, Observation } from '../../src/diagnostics/observations.ts'
import type { DiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import type { DriverDeclaration } from '../../src/driver/capabilities.ts'
import type { BrowserCommand, NewPageOptions, OwnedBrowser, OwnedPage, PageNavigation, PageReading, SessionIdentity, TextQuery } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { DiagnosticIdentity, DiagnosticLimits, DiagnosticRecord, DiagnosticsSummary } from '../../src/protocol/diagnostics.ts'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type { LaunchBrowser } from '../../src/runner/browser-pool.ts'
import type { DiagnosticsConfig, RunOptions } from '../../src/runner/contract.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { validateConfig } from '../../src/config/validate.ts'
import { parseArtifact, redactArtifactText } from '../../src/diagnostics/artifact.ts'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy, policyFailure, resolveDiagnostics, strictMatches, withDiagnosticsFailure } from '../../src/diagnostics/policy.ts'
import { describeConsole, describeNetwork, diagnosticsCardLines, diagnosticsTotals } from '../../src/diagnostics/report.ts'
import { isTokenSegment, sanitizeText, sanitizeUrl } from '../../src/diagnostics/sanitize.ts'
import { AttemptBudget, SessionCapture } from '../../src/diagnostics/session-capture.ts'
import { defaultDiagnosticLimits } from '../../src/protocol/diagnostics.ts'
import { eventsFile, resultFile } from '../../src/protocol/run-folder.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { ArtifactFiles } from '../../src/reporters/html/artifact-files.ts'
import { testEvidence } from '../../src/reporters/html/evidence-status.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { pageScope } from '../support/page-scope.ts'
import { newRunFolder, quickTimeouts, readEvents, rootDir, supportFile } from '../support/run-harness.ts'

describe('diagnostics policy and attempt reporting', () => {
  const identity = { testId: 'a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
  const time = '2026-10-03T00:00:00.000Z'

  const records: DiagnosticRecord[] = [
    { type: 'runtime_error', ...identity, id: 'e1', kind: 'uncaught', message: { text: 'Uncaught Error: boom', truncated: false, length: 20 }, time, stack: [] },
    { type: 'runtime_error', ...identity, id: 'e2', kind: 'unhandled_rejection', message: { text: 'Uncaught (in promise) Error: later', truncated: false, length: 34 }, time, stack: [], handledLater: true },
    { type: 'console', ...identity, id: 'c1', consoleType: 'error', level: 'error', origin: 'page', text: { text: 'save failed', truncated: false, length: 11 }, time },
    { type: 'console', ...identity, id: 'c2', consoleType: 'error', level: 'error', origin: 'browser', source: 'network', text: { text: 'Failed to load resource', truncated: false, length: 23 }, time },
    { type: 'network.request', ...identity, requestId: 'n1', method: 'GET', url: 'http://app.test/favicon.ico', time },
    { type: 'network.response', ...identity, requestId: 'n1', status: 404, time },
    { type: 'network.request', ...identity, requestId: 'n2', method: 'POST', url: 'http://app.test/api/tasks', time },
    { type: 'network.response', ...identity, requestId: 'n2', status: 500, time },
    { type: 'network.request', ...identity, requestId: 'n3', method: 'GET', url: 'http://127.0.0.1:9/refused', time },
    { type: 'network.failed', ...identity, requestId: 'n3', time, reason: 'net::ERR_CONNECTION_REFUSED' },
    { type: 'network.request', ...identity, requestId: 'n4', method: 'GET', url: 'http://app.test/left', time },
    { type: 'network.failed', ...identity, requestId: 'n4', time, reason: 'net::ERR_ABORTED', canceled: true },
  ]

  function policy(overrides: Partial<DiagnosticsPolicy>): DiagnosticsPolicy {
    return { ...defaultDiagnosticsPolicy, ...overrides }
  }

  const allRules = { runtimeErrors: true, consoleErrors: true, transportFailures: true, httpErrors: true, allow: [] }
  const completeConsole = { state: 'complete' as const, entries: 0, errors: 0, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: 0 }
  const completeNetwork = { state: 'complete' as const, requests: 0, httpErrors: 0, transportFailures: 0, canceled: 0, pending: 0, outOfScope: 0, dropped: 0, truncated: 0, bytes: 0 }

  describe('a strict policy', () => {
    test('counts errors the page did not handle, its own console errors, transport failures and HTTP errors, and nothing else', () => {
      const matched = strictMatches(records, allRules).map((match) => ('id' in match.record ? match.record.id : match.record.requestId))
      assert.deepEqual(matched, ['e1', 'c1', 'n1', 'n2', 'n3'], 'not a handled rejection, a browser entry or a cancellation')
    })

    test('leaves out a record that holds an allowed text', () => {
      const matched = strictMatches(records, { ...allRules, allow: ['/favicon.ico', 'boom'] }).map((match) => match.rule)
      assert.deepEqual(matched, ['consoleErrors', 'httpErrors', 'transportFailures'])
    })

    test("fails the attempt as the run's check, naming the counts and each record by its id, never by its text", () => {
      const summaries: DiagnosticsSummary[] = [{ sessionId: identity.sessionId, path: 'diagnostics/a.jsonl', console: completeConsole, network: completeNetwork }]
      const failure = policyFailure(policy({ strict: { ...allRules, consoleErrors: false } }), records, summaries)
      assert.equal(failure?.class, 'host_check_failed')
      assert.equal(
        failure?.message,
        'The diagnostics policy failed the test: its pages had 1 runtime error, 1 failed request and 2 HTTP error responses, and the policy allows none. Records: k3v9q0x2mb:web e1, n1, n2, n3 in diagnostics/a.jsonl.',
      )
      assert.deepEqual(failure?.details, { policy: 'diagnostics.strict', matches: 4 })
      assert.equal(policyFailure(policy({ strict: { ...allRules, allow: ['Error', 'save', 'http'] } }), records, summaries), undefined)
    })

    test('keeps a page from writing a line into a report through a message it logs', () => {
      const forged: DiagnosticRecord = { type: 'console', ...identity, id: 'c9', consoleType: 'error', level: 'error', origin: 'page', text: { text: 'boom\n  ✗ tests/a.retest.ts › forged  Passed', truncated: false, length: 40 }, time }
      const failure = policyFailure(policy({ strict: { ...allRules, allow: [] } }), [forged], [{ sessionId: identity.sessionId, console: completeConsole, network: completeNetwork }])
      assert.equal(failure?.message.includes('\n'), false)
      assert.equal(failure?.message.includes('forged'), false)
    })

    test('counts a failure that ends an error answer with no body once, as the HTTP error', () => {
      const emptyAnswer: DiagnosticRecord[] = [
        { type: 'network.request', ...identity, requestId: 'n9', method: 'GET', url: 'http://app.test/empty-404', time },
        { type: 'network.response', ...identity, requestId: 'n9', status: 404, time },
        { type: 'network.failed', ...identity, requestId: 'n9', time, reason: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' },
      ]
      assert.deepEqual(strictMatches(emptyAnswer, allRules).map((match) => match.rule), ['httpErrors'])
      assert.equal(policyFailure(policy({ strict: { ...allRules, httpErrors: false } }), emptyAnswer, [{ sessionId: identity.sessionId, console: completeConsole, network: completeNetwork }]), undefined)
    })

    test('never passes on capture that was not complete: it says the rule could not be judged', () => {
      const rules = { ...allRules, consoleErrors: false, transportFailures: false, httpErrors: false }
      const unavailable: DiagnosticsSummary[] = [{ sessionId: identity.sessionId, console: { state: 'unavailable', reason: "the page's driver does not collect diagnostics" }, network: { state: 'unavailable', reason: "the page's driver does not collect diagnostics" } }]
      const missing = policyFailure(policy({ strict: rules }), [], unavailable)
      assert.equal(missing?.class, 'reporting_failed')
      assert.equal(missing?.message, "The diagnostics policy could not judge the test: its strict rules read capture that was not complete, so a record they would count may be missing: k3v9q0x2mb:web console was unavailable: the page's driver does not collect diagnostics.")
      const overflowed: DiagnosticsSummary[] = [{ sessionId: identity.sessionId, console: { ...completeConsole, state: 'partial', reason: "40 messages over the attempt's limits were dropped", dropped: 40 }, network: completeNetwork }]
      const partial = policyFailure(policy({ strict: rules }), [], overflowed)
      assert.equal(partial?.class, 'reporting_failed')
      assert.match(partial?.message ?? '', /could not judge the test: .* console was partial: 40 messages/)
      assert.equal(policyFailure(policy({ strict: { ...allRules, runtimeErrors: false, consoleErrors: false } }), [], overflowed), undefined, 'a network rule reads only the network')
      const both = policyFailure(policy({ strict: rules }), records, overflowed)
      assert.equal(both?.class, 'host_check_failed', 'a match found stays first')
      assert.match(String(both?.details?.['also']), /^reporting_failed: The diagnostics policy could not judge the test/)
    })

    test('never replaces a failure the test already had', () => {
      const own = { class: 'check_failed' as const, message: 'Expected "Saved".' }
      const diagnostics = policyFailure(policy({ strict: allRules }), records, [])
      const kept = withDiagnosticsFailure(own, diagnostics)
      assert.equal(kept?.class, 'check_failed')
      assert.match(String(kept?.details?.['also']), /^host_check_failed: The diagnostics policy failed the test/)
      assert.equal(withDiagnosticsFailure(undefined, undefined), undefined)
    })
  })

  describe('a required capture', () => {
    const complete = { state: 'complete' as const, entries: 0, errors: 0, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: 0 }
    const network = { state: 'complete' as const, requests: 0, httpErrors: 0, transportFailures: 0, canceled: 0, pending: 0, outOfScope: 0, dropped: 0, truncated: 0, bytes: 0 }

    test('passes a complete capture, empty or not, and refuses a partial or unavailable one as reporting_failed', () => {
      const required = policy({ requireComplete: true })
      assert.equal(policyFailure(required, [], [{ sessionId: 's:web', console: complete, network }]), undefined)
      const partial: DiagnosticsSummary = { sessionId: 's:web', console: { ...complete, state: 'partial', reason: "3 messages over the attempt's limits were dropped", dropped: 3 }, network: { state: 'unavailable', reason: "the page's driver does not collect diagnostics" } }
      const failure = policyFailure(required, [], [partial])
      assert.equal(failure?.class, 'reporting_failed')
      assert.equal(failure?.message, "The diagnostics policy requires complete capture, and it was not complete: s:web console was partial: 3 messages over the attempt's limits were dropped; s:web network was unavailable: the page's driver does not collect diagnostics.")
      assert.equal(policyFailure(policy({}), [], [partial]), undefined, 'without the policy, capture loss fails nothing')
    })
  })

  describe('the policy a run follows', () => {
    test('is the host block when given, else the config, else capture on with nothing strict', () => {
      const configured = policy({ requireComplete: true })
      assert.deepEqual(resolveDiagnostics(undefined, undefined), { ok: true, policy: defaultDiagnosticsPolicy })
      assert.deepEqual(resolveDiagnostics(undefined, configured), { ok: true, policy: configured })
      const host = resolveDiagnostics({ strict: { httpErrors: true, allow: ['/favicon.ico'] }, limits: { requests: 10, textLength: undefined } }, configured)
      assert.deepEqual(host, { ok: true, policy: { capture: true, requireComplete: false, strict: { runtimeErrors: false, consoleErrors: false, transportFailures: false, httpErrors: true, allow: ['/favicon.ico'] }, limits: { ...defaultDiagnosticLimits, requests: 10 } } })
    })

    test('refuses a host block it cannot read, naming every key at fault', () => {
      const refused = resolveDiagnostics(JSON.parse('{"capture":false,"requireComplete":true,"strict":{},"limits":{"requests":-1,"bodies":5}}'), undefined)
      assert.equal(refused.ok, false)
      if (refused.ok) return
      assert.equal(refused.failure.class, 'usage')
      assert.match(refused.failure.message, /^RunOptions\.diagnostics has 5 problems: /)
      for (const part of ['diagnostics.strict: expected at least one of', 'diagnostics.limits.requests:', 'diagnostics.limits.bodies: unknown key', 'diagnostics.requireComplete: cannot be true while capture is false', 'diagnostics.strict: cannot be set while capture is false']) {
        assert.ok(refused.failure.message.includes(part), part)
      }
    })

    test('is read from a config, which refuses an unknown key under it', () => {
      const loaded = validateConfig({ apps: { web: { browser: 'chrome' } }, diagnostics: { strict: { runtimeErrors: true }, limits: { consoleEntries: 5 } } }, 'retest.config.ts')
      assert.ok(loaded.ok)
      assert.equal(loaded.config.diagnostics?.strict?.runtimeErrors, true)
      assert.equal(loaded.config.diagnostics?.limits.consoleEntries, 5)
      const wrong = validateConfig({ apps: { web: { browser: 'chrome' } }, diagnostics: { strcit: true } }, 'retest.config.ts')
      assert.equal(wrong.ok ? '' : wrong.failure.message, 'retest.config.ts: diagnostics.strcit: unknown key')
    })
  })

  function scriptedPage(options: { refuse?: string } = {}): { page: Pick<OwnedPage, 'collectDiagnostics'>; sink: () => DiagnosticSink; stops: () => number } {
    let sink: DiagnosticSink | undefined
    let stops = 0
    const collection: DiagnosticCollection = { scope: pageScope, stop: () => void (stops += 1) }
    const page: Pick<OwnedPage, 'collectDiagnostics'> = {
      collectDiagnostics: async (given) => {
        if (options.refuse !== undefined) throw new Error(options.refuse)
        sink = given
        return collection
      },
    }
    return {
      page,
      sink: () => {
        assert.ok(sink !== undefined)
        return sink
      },
      stops: () => stops,
    }
  }

  function onlySummary(summaries: readonly DiagnosticsSummary[]): DiagnosticsSummary {
    assert.equal(summaries.length, 1)
    const [summary] = summaries
    assert.ok(summary !== undefined)
    return summary
  }

  function latePage(delayMs: number): { page: Pick<OwnedPage, 'collectDiagnostics'>; made: () => boolean; listening: () => number } {
    let made = false
    let listening = 0
    return {
      page: {
        collectDiagnostics: async () => {
          await delay(delayMs)
          made = true
          listening += 1
          return { scope: pageScope, stop: () => void (listening -= 1) }
        },
      },
      made: () => made,
      listening: () => listening,
    }
  }

  function session(app: string): SessionIdentity {
    return { sessionId: `k3v9q0x2mb:${app}`, owner: { runId: 'run', testId: identity.testId, attemptId: identity.attemptId, app }, runtime: { kind: 'web', engine: 'chromium', product: 'Chrome', version: '154', executablePath: '/chrome', processIds: [1] } }
  }

  describe("an attempt's diagnostics", () => {
    function attempt(overrides: Partial<DiagnosticsPolicy> = {}, writeFails = false): { diagnostics: AttemptDiagnostics; events: EventBody[]; written: Map<string, string>; redactor: Redactor } {
      const events: EventBody[] = []
      const written = new Map<string, string>()
      const redactor = new Redactor()
      const diagnostics = new AttemptDiagnostics({
        policy: policy(overrides),
        redactor,
        writeArtifact: (path, bytes) => {
          if (writeFails) throw new Error('the disk is full')
          written.set(path, Buffer.from(bytes).toString('utf8'))
        },
        emit: (body) => void events.push(body),
        testId: identity.testId,
        attemptId: identity.attemptId,
        variant: { web: 'chrome' },
        named: true,
        clock: () => Date.parse(time),
      })
      return { diagnostics, events, written, redactor }
    }

    test('says a page whose driver collects nothing is unavailable, and that a capture which would not start is too', async () => {
      const { diagnostics, events, written } = attempt()
      const refusing = scriptedPage({ refuse: 'Could not collect diagnostics within 10 ms.' })
      await diagnostics.start([{ app: 'web', page: {}, session: session('web') }, { app: 'admin', page: refusing.page, session: session('admin') }], 10)
      const { summaries } = diagnostics.finish('attempt_ended')
      assert.deepEqual(summaries, [
        { app: 'web', sessionId: 'k3v9q0x2mb:web', console: { state: 'unavailable', reason: "the page's driver does not collect diagnostics" }, network: { state: 'unavailable', reason: "the page's driver does not collect diagnostics" } },
        { app: 'admin', sessionId: 'k3v9q0x2mb:admin', console: { state: 'unavailable', reason: 'Retest could not start capture: Could not collect diagnostics within 10 ms.' }, network: { state: 'unavailable', reason: 'Retest could not start capture: Could not collect diagnostics within 10 ms.' } },
      ])
      assert.deepEqual(events.map((event) => event.type), ['diagnostics.finished', 'diagnostics.finished'], 'no start marker for a capture that never started')
      assert.equal(written.size, 0)
    })

    test('that answers after the parent stopped waiting is stopped at once, keeps no listener, and the capture is unavailable', async () => {
      const { diagnostics } = attempt()
      const late = latePage(1400)
      await diagnostics.start([{ app: 'web', page: late.page, session: session('web') }], 200)
      const summary = onlySummary(diagnostics.finish('attempt_ended').summaries)
      assert.deepEqual(summary.console, { state: 'unavailable', reason: 'Retest could not start capture: the page did not answer within 200 ms.' })
      await delay(800)
      assert.ok(late.made(), 'the collector answered in the end')
      assert.equal(late.listening(), 0, 'the late collector was stopped when it answered')
    })

    test('waits for no page once the run stops, and stops a collector that answers afterwards', async () => {
      const { diagnostics, events } = attempt()
      let answer: ((collection: DiagnosticCollection) => void) | undefined
      let stops = 0
      const slow: Pick<OwnedPage, 'collectDiagnostics'> = { collectDiagnostics: () => new Promise((resolve) => (answer = resolve)) }
      const stop = Promise.withResolvers<void>()
      const starting = diagnostics.start([{ app: 'web', page: slow, session: session('web') }, { app: 'admin', page: scriptedPage().page, session: session('admin') }], 60_000, stop.promise)
      stop.resolve()
      const waited = performance.now()
      await starting
      assert.ok(performance.now() - waited < 1000, 'the stop ended the wait at once')
      answer?.({ scope: pageScope, stop: () => void (stops += 1) })
      await Promise.resolve()
      assert.equal(stops, 1, 'the late collector was stopped')
      const { summaries } = diagnostics.finish('run_interrupted')
      const reason = 'the run was interrupted before capture started'
      assert.deepEqual(summaries.map((summary) => summary.console), [{ state: 'unavailable', reason }, { state: 'unavailable', reason }])
      assert.deepEqual(events.map((event) => event.type), ['diagnostics.finished', 'diagnostics.finished'])
    })

    test('starts nothing when capture is off, and says so', async () => {
      const { diagnostics, events } = attempt({ capture: false })
      const scripted = scriptedPage()
      await diagnostics.start([{ app: 'web', page: scripted.page, session: session('web') }], 10)
      assert.deepEqual(diagnostics.finish('attempt_ended').summaries, [{ app: 'web', sessionId: 'k3v9q0x2mb:web', console: { state: 'disabled' }, network: { state: 'disabled' } }])
      assert.deepEqual(events.map((event) => event.type), ['diagnostics.finished'])
    })

    test('writes one artifact per session, between its markers, redacted again with what the run learned since', async () => {
      const { diagnostics, events, written, redactor } = attempt({ strict: { ...allRules, allow: [] } })
      const scripted = scriptedPage()
      await diagnostics.start([{ app: 'web', page: scripted.page, session: session('web') }], 10)
      scripted.sink().observe({ kind: 'console', consoleType: 'error', level: 'error', origin: 'page', text: 'code 739104 rejected', time: Date.parse(time) })
      redactor.learn('code', '739104')
      const { summaries, failure } = diagnostics.finish('attempt_ended')
      assert.equal(scripted.stops(), 1, 'the collector was stopped')
      const [summary] = summaries
      assert.ok(summary?.path !== undefined)
      assert.equal(summary.path, `diagnostics/${summary.path.slice('diagnostics/'.length)}`)
      assert.match(summary.path, /^diagnostics\/a-retest-ts-saves-[a-z0-9]+-k3v9q0x2mb-web-[a-z0-9]+\.jsonl$/)
      const text = written.get(summary.path) ?? ''
      assert.equal(text.includes('739104'), false)
      const reading = parseArtifact(text, summary.path)
      assert.ok(reading.ok)
      assert.deepEqual(reading.lines.map((line) => line.type), ['capture.started', 'console', 'capture.finished'])
      assert.equal(reading.lines[1]?.type === 'console' ? reading.lines[1].text.text : '', 'code {{code}} rejected')
      assert.deepEqual(events.map((event) => event.type), ['diagnostics.started', 'diagnostics.finished'])
      assert.match(failure?.message ?? '', /1 console error, and the policy allows none\. Records: k3v9q0x2mb:web c1 in diagnostics\/a-retest-ts-saves-[a-z0-9]+-k3v9q0x2mb-web-[a-z0-9]+\.jsonl\.$/)
    })

    test('says a capture whose artifact could not be saved is unavailable, and still judges what the page did', async () => {
      const { diagnostics } = attempt({ strict: { ...allRules, allow: [] } }, true)
      const scripted = scriptedPage()
      await diagnostics.start([{ app: 'web', page: scripted.page, session: session('web') }], 10)
      scripted.sink().observe({ kind: 'runtime_error', key: '1', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: Date.parse(time), stack: [] })
      const { summaries, failure } = diagnostics.finish('attempt_ended')
      assert.deepEqual(summaries[0]?.console, { state: 'unavailable', reason: 'Retest could not save the diagnostics artifact: the disk is full' })
      assert.equal(summaries[0]?.path, undefined)
      assert.equal(failure?.class, 'host_check_failed')
    })

    test('a page Retest does not capture is marked not_captured, fails no strict run and is never silent, while a lost capture still fails', async () => {
      const strict = { runtimeErrors: true, consoleErrors: false, transportFailures: false, httpErrors: false, allow: [] }
      const { diagnostics } = attempt({ strict, requireComplete: true })
      const scripted = scriptedPage()
      await diagnostics.start([{ app: 'web', page: scripted.page, session: session('web') }], 10)
      diagnostics.notCaptured('web/popup-1', session('web/popup-1'), 'popups are not captured')
      const { summaries, failure } = diagnostics.finish('attempt_ended')
      assert.equal(failure, undefined)
      const popup = summaries.find((summary) => summary.app === 'web/popup-1')
      assert.deepEqual(popup, {
        app: 'web/popup-1',
        sessionId: 'k3v9q0x2mb:web/popup-1',
        console: { state: 'not_captured', reason: 'popups are not captured' },
        network: { state: 'not_captured', reason: 'popups are not captured' },
      })
      assert.deepEqual(diagnosticsCardLines(popup === undefined ? [] : [popup], 'run'), [
        { label: 'Diagnostics', value: 'web/popup-1: console not captured: popups are not captured · network not captured: popups are not captured' },
      ])
      const makeTest = (items: DiagnosticsSummary[]) => ({
        testId: 't', name: 't', file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 }, attemptId: 'a', status: 'passed' as const, durationMs: 1, assertionCount: 1, evidence: [], diagnostics: items,
      })
      assert.deepEqual(diagnosticsTotals([makeTest(summaries)]), ['1 page not captured'])
      const evidence = testEvidence(makeTest(summaries), [], new ArtifactFiles(tmpdir())).status
      assert.equal(evidence.state, 'partial', 'the report never calls this evidence complete')
      assert.deepEqual(evidence.reasons.filter((reason) => reason.includes('popups')), ['the console capture is not captured: popups are not captured', 'the network capture is not captured: popups are not captured'])

      const lost = attempt({ strict })
      const lostPage = scriptedPage()
      await lost.diagnostics.start([{ app: 'web', page: lostPage.page, session: session('web') }], 10)
      lost.diagnostics.notCaptured('web/popup-1', session('web/popup-1'), 'popups are not captured')
      lostPage.sink().lost({ kind: 'page_crashed', reason: 'the page crashed', time: Date.parse(time) })
      const ended = lost.diagnostics.finish('attempt_ended')
      assert.equal(ended.failure?.class, 'reporting_failed')
      assert.match(ended.failure?.message ?? '', /k3v9q0x2mb:web console was partial: the page crashed/)
      assert.doesNotMatch(ended.failure?.message ?? '', /popup-1/)
    })

    test('redacts an artifact again in place, record by record, and leaves a line it cannot read as it was', () => {
      const line = JSON.stringify({ type: 'console', ...identity, id: 'c1', consoleType: 'log', level: 'info', origin: 'page', text: { text: 'a "quoted" hunter2', truncated: false, length: 18 }, time })
      const redacted = redactArtifactText(`${line}\nnot json\n`, (text) => text.replace('hunter2', '{{password}}'))
      assert.equal(redacted, `${line.replace('hunter2', '{{password}}')}\nnot json\n`)
    })
  })

  describe('how reports speak of diagnostics', () => {
    const consoleCounts = { state: 'complete' as const, entries: 4, errors: 1, warnings: 2, runtimeErrors: 1, handledLater: 0, dropped: 0, truncated: 1, bytes: 900 }
    const networkCounts = { state: 'partial' as const, reason: "2 requests over the attempt's limits were dropped", requests: 5, httpErrors: 1, transportFailures: 1, canceled: 0, pending: 1, outOfScope: 2, dropped: 2, truncated: 0, bytes: 3000 }

    test('in counts and states, never in the words of a message', () => {
      assert.equal(describeConsole(consoleCounts), 'console 4 entries, 1 error, 2 warnings, 1 runtime error, 1 cut')
      assert.equal(describeNetwork(networkCounts), "network partial (5 requests, 1 HTTP error, 1 failed, 1 pending, 2 out of scope, 2 dropped): 2 requests over the attempt's limits were dropped")
      assert.equal(describeConsole({ ...consoleCounts, entries: 0, runtimeErrors: 0 }), 'console empty')
      assert.equal(describeConsole({ state: 'unavailable', reason: 'the page crashed' }), 'console unavailable: the page crashed')
      const lines = diagnosticsCardLines([{ app: 'web', sessionId: 's:web', path: 'diagnostics/a.jsonl', scope: pageScope, console: consoleCounts, network: networkCounts }], 'run')
      assert.deepEqual(lines, [
        { label: 'Diagnostics', value: `web: ${describeConsole(consoleCounts)} · ${describeNetwork(networkCounts)} · ${join('run', 'diagnostics/a.jsonl')}` },
      ])
      assert.equal(describeConsole({ ...consoleCounts, runtimeErrors: 0, handledLater: 1 }), 'console 4 entries, 1 error, 2 warnings, 1 handled later, 1 cut')
      assert.deepEqual(diagnosticsCardLines([{ sessionId: 's:page', console: { state: 'disabled' }, network: { state: 'disabled' } }], 'run'), [{ label: 'Diagnostics', value: 'capture disabled' }])
      const electronScope = { ...pageScope, console: { ...pageScope.console, notCovered: ['main_process' as const, 'other_windows' as const] }, network: { ...pageScope.network, notCovered: ['main_process' as const, 'other_windows' as const] } }
      const electronLines = diagnosticsCardLines([{ app: 'desktop', sessionId: 's:desktop', path: 'diagnostics/e.jsonl', scope: electronScope, console: consoleCounts, network: networkCounts }], 'run')
      assert.equal(electronLines.length, 2)
      assert.equal(electronLines[1]?.label, 'Scope')
      assert.match(electronLines[1]?.value ?? '', /^desktop: Retest does not capture the console or the requests of an Electron app's main process\./)
    })

    test('add up across tests only what is worth a look', () => {
      const summary: DiagnosticsSummary = { sessionId: 's:web', console: consoleCounts, network: networkCounts }
      const quiet: DiagnosticsSummary = { sessionId: 's:web', console: { ...consoleCounts, errors: 0, runtimeErrors: 0, truncated: 0 }, network: { ...networkCounts, state: 'complete', httpErrors: 0, transportFailures: 0 } }
      const makeTest = (diagnostics: DiagnosticsSummary[]) => ({ testId: 't', name: 't', file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 }, attemptId: 'a', status: 'passed' as const, durationMs: 1, assertionCount: 1, evidence: [], diagnostics })
      assert.deepEqual(diagnosticsTotals([makeTest([summary]), makeTest([summary])]), ['2 runtime errors', '2 console errors', '2 HTTP errors', '2 failed requests', '2 partial captures', '2 records cut'])
      assert.equal(diagnosticsTotals([makeTest([quiet])]), undefined)
      const unavailable: DiagnosticsSummary = { sessionId: 's:web', console: { state: 'unavailable', reason: 'none' }, network: { state: 'unavailable', reason: 'none' } }
      assert.deepEqual(diagnosticsTotals([makeTest([unavailable])]), ['1 unavailable capture'], 'a capture that was never there is told apart from a quiet one')
    })
  })
})

describe('diagnostics in runs', () => {
  function escape(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  const diagnosticsFolder = escape(join('run', 'diagnostics'))

  class DiagnosedPage implements OwnedPage {
    readonly #inner: OwnedPage
    readonly #hangs: boolean
    readonly #onCapture: (() => void) | undefined
    #sink: DiagnosticSink | undefined
    stops = 0

    constructor(inner: OwnedPage, hangs: boolean, onCapture: (() => void) | undefined) {
      this.#inner = inner
      this.#hangs = hangs
      this.#onCapture = onCapture
    }

    get capabilities(): DriverDeclaration {
      return this.#inner.capabilities
    }

    get url(): string | undefined {
      return this.#inner.url
    }

    readPage(queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
      return this.#inner.readPage(queries, timeoutMs)
    }

    onNavigation(listener: (navigation: PageNavigation) => void): () => void {
      return this.#inner.onNavigation(listener)
    }

    captureState(timeoutMs: number): Promise<StorageState> {
      return this.#inner.captureState(timeoutMs)
    }

    async execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<CommandResult> {
      const result = await this.#inner.execute(command, timeoutMs, signal, commandToken)
      if (command.kind === 'goto' && this.#sink !== undefined) {
        const time = Date.now()
        this.#sink.observe({ kind: 'console', consoleType: 'error', level: 'error', origin: 'page', text: `could not load ${command.url}`, time })
        this.#sink.observe({ kind: 'request', key: `${command.url}#1`, method: 'GET', url: `http://127.0.0.1:4173${command.url}`, time })
        this.#sink.observe({ kind: 'response', key: `${command.url}#1`, status: 500, time })
        this.#sink.observe({ kind: 'finished', key: `${command.url}#1`, time, durationMs: 1.5 })
      }
      return result
    }

    screenshot(timeoutMs: number): Promise<Uint8Array> {
      return this.#inner.screenshot(timeoutMs)
    }

    dispose(timeoutMs: number): Promise<void> {
      return this.#inner.dispose(timeoutMs)
    }

    async collectDiagnostics(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection> {
      this.#onCapture?.()
      if (this.#hangs) await new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())
      this.#sink = sink
      return { scope: pageScope, stop: () => void (this.stops += 1) }
    }
  }

  class DiagnosedBrowser implements OwnedBrowser {
    readonly #inner: OwnedBrowser
    readonly #hangs: boolean
    readonly #onCapture: (() => void) | undefined
    readonly pages: DiagnosedPage[] = []

    get capabilities(): DriverDeclaration {
      return this.#inner.capabilities
    }

    constructor(inner: OwnedBrowser, hangs: boolean, onCapture: (() => void) | undefined) {
      this.#inner = inner
      this.#hangs = hangs
      this.#onCapture = onCapture
    }

    get product(): string {
      return this.#inner.product
    }

    get version(): string {
      return this.#inner.version
    }

    get userAgent(): string {
      return this.#inner.userAgent
    }

    get pid(): number {
      return this.#inner.pid
    }

    get executablePath(): string {
      return this.#inner.executablePath
    }

    get connected(): boolean {
      return this.#inner.connected
    }

    async newPage(options: NewPageOptions, timeoutMs: number): Promise<OwnedPage> {
      const page = new DiagnosedPage(await this.#inner.newPage(options, timeoutMs), this.#hangs, this.#onCapture)
      this.pages.push(page)
      return page
    }

    onDisconnect(listener: (reason: string) => void): () => void {
      return this.#inner.onDisconnect(listener)
    }

    close(timeoutMs: number): Promise<void> {
      return this.#inner.close(timeoutMs)
    }
  }

  type Ran = { result: RunResult; events: RetestEvent[]; folder: string; human: string; agent: string; browsers: DiagnosedBrowser[] }
  type RunCase = { diagnose?: boolean; hangs?: boolean; onCapture?: () => void; diagnostics?: DiagnosticsConfig; signal?: AbortSignal; setupMs?: number }

  async function run(names: readonly string[], options: RunCase = {}): Promise<Ran> {
    const folder = newRunFolder()
    const { launch } = fakeLauncher()
    const browsers: DiagnosedBrowser[] = []
    const diagnosing: LaunchBrowser = async (launchOptions, timeoutMs) => {
      const browser = new DiagnosedBrowser(await launch(launchOptions, timeoutMs), options.hangs === true, options.onCapture)
      browsers.push(browser)
      return browser
    }
    let human = ''
    let agent = ''
    const runOptions: RunOptions = {
      files: names.map(supportFile),
      rootDir,
      apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
      timeouts: { ...quickTimeouts, ...(options.setupMs === undefined ? {} : { setup: options.setupMs }) },
      outputDir: folder,
      headless: true,
      workers: 1,
      signal: options.signal ?? new AbortController().signal,
      lastRunFile: false,
      ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    }
    const reporters = [
      createHumanReporter({ stdout: { write: (text: string) => ((human += text), true) }, stderr: { write: () => true }, color: false, runFolder: 'run' }),
      createAgentReporter({ stdout: { write: (text: string) => ((agent += text), true) }, runFolder: 'run' }),
    ]
    const result = await runFilesWith(runOptions, reporters, options.diagnose === true ? diagnosing : launch)
    return { result, events: readEvents(folder).events, folder, human, agent, browsers }
  }

  function onlyTest(result: RunResult, name: string): RunResult['files'][number]['tests'][number] {
    const found = result.files.flatMap((file) => file.tests).find((entry) => entry.name === name)
    assert.ok(found !== undefined, name)
    return found
  }

  describe('diagnostics in a run with a driver that collects none', async () => {
    const ran = await run(['passing.retest.ts'])

    test('every test that ran says its capture is unavailable, and why, and passes as before', () => {
      assert.equal(ran.result.exitCode, 0)
      const saves = onlyTest(ran.result, 'saves a task')
      const reason = "the page's driver does not collect diagnostics"
      assert.deepEqual(saves.diagnostics, [{ sessionId: `${saves.attemptId}:page`, console: { state: 'unavailable', reason }, network: { state: 'unavailable', reason } }])
      assert.equal(existsSync(join(ran.folder, 'diagnostics')), false, 'no artifact claims a capture')
      assert.equal(ran.events.filter((event) => event.type === 'diagnostics.started').length, 0)
    })

    test('the reports count the captures that were never there, so they read apart from complete, quiet ones', () => {
      assert.match(ran.human, new RegExp(`\\n {2}Diagnostics {2}3 unavailable captures · ${diagnosticsFolder}\\n`))
      assert.match(ran.agent, new RegExp(`\\ndiagnostics: 3 unavailable captures; ${diagnosticsFolder}\\n`))
    })
  })

  describe('diagnostics in a run whose pages collect them', async () => {
    const ran = await run(['passing.retest.ts'], { diagnose: true })

    test('each attempt has an artifact its result and its events name, and every collector is stopped', () => {
      assert.equal(ran.result.exitCode, 0, 'console errors and HTTP errors fail nothing by default')
      const saves = onlyTest(ran.result, 'saves a task')
      const [summary] = saves.diagnostics ?? []
      assert.ok(summary?.path !== undefined)
      const reading = parseArtifact(readFileSync(join(ran.folder, summary.path), 'utf8'), summary.path)
      assert.ok(reading.ok)
      assert.deepEqual(reading.lines.map((line) => line.type), ['capture.started', 'console', 'network.request', 'network.response', 'network.finished', 'capture.finished'])
      assert.deepEqual(summary.console, { state: 'complete', entries: 1, errors: 1, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: summary.console.state === 'complete' ? summary.console.bytes : 0 })
      const finished = ran.events.filter((event) => event.type === 'diagnostics.finished' && event.attemptId === saves.attemptId)
      assert.deepEqual(finished.map((event) => (event.type === 'diagnostics.finished' ? event.diagnostics : undefined)), [summary])
      assert.ok(ran.browsers.flatMap((browser) => browser.pages).every((page) => page.stops === 1))
    })

    test('a result rebuilt from the events keeps every reference, and a capture cut off with the run reads as unavailable', () => {
      rmSync(join(ran.folder, resultFile))
      const rebuilt = readRunFolder(ran.folder).result
      for (const entry of ran.result.files.flatMap((file) => file.tests)) {
        assert.deepEqual(onlyTest(rebuilt, entry.name).diagnostics, entry.diagnostics, entry.name)
      }
      const lines = readFileSync(join(ran.folder, eventsFile), 'utf8').split('\n').filter((line) => line !== '')
      const cut = lines.slice(0, lines.findIndex((line) => line.includes('"type":"diagnostics.finished"')))
      writeFileSync(join(ran.folder, eventsFile), `${cut.join('\n')}\n`)
      const stopped = readRunFolder(ran.folder).result
      const [summary] = onlyTest(stopped, 'saves a task').diagnostics ?? []
      assert.deepEqual([summary?.console, summary?.path], [{ state: 'unavailable', reason: 'the run stopped before this capture was written' }, undefined])
      assert.equal(stopped.complete, false)
    })
  })

  describe('a declared policy in a run', () => {
    test('a strict policy fails each test that otherwise passed, from the parent, and the run exits 1', async () => {
      const ran = await run(['passing.retest.ts'], { diagnose: true, diagnostics: { strict: { httpErrors: true } } })
      assert.equal(ran.result.exitCode, 1)
      const saves = onlyTest(ran.result, 'saves a task')
      assert.deepEqual([saves.status, saves.failure?.class], ['failed', 'host_check_failed'])
      assert.match(saves.failure?.message ?? '', /^The diagnostics policy failed the test: its pages had 1 HTTP error response, and the policy allows none\. Records: \S+:page n1 in diagnostics\/\S+\.jsonl\.$/)
      const policy = ran.events.find((event) => event.type === 'diagnostics.started')
      assert.deepEqual(policy?.type === 'diagnostics.started' ? policy.policy : undefined, { strict: { httpErrors: true } })
      assert.match(ran.human, new RegExp(`Diagnostics {6}console 1 entry, 1 error · network 1 request, 1 HTTP error · ${diagnosticsFolder}${escape(sep)}\\S+\\n`), 'the card names the counts and the artifact')
      assert.doesNotMatch(ran.human, /\n {4}Scope /)
      assert.match(ran.agent, new RegExp(`\\n {2}diagnostics console 1 entry, 1 error · network 1 request, 1 HTTP error · ${diagnosticsFolder}${escape(sep)}\\S+\\n`))
      assert.doesNotMatch(ran.agent, /\n {2}scope /)
      for (const words of ['could not load', 'GET http']) assert.equal(ran.human.includes(words) || ran.agent.includes(words), false, `no report prints ${words}`)
    })

    test('a required capture keeps a test whose driver collects none from passing, as an error, and its card says why', async () => {
      const ran = await run(['passing.retest.ts'], { diagnostics: { requireComplete: true } })
      assert.equal(ran.result.exitCode, 2)
      const saves = onlyTest(ran.result, 'saves a task')
      assert.deepEqual([saves.status, saves.failure?.class], ['error', 'reporting_failed'])
      const reason = "the page's driver does not collect diagnostics"
      assert.match(ran.human, new RegExp(`\\n {4}Diagnostics {6}console unavailable: ${reason} · network unavailable: ${reason}\\n`))
      assert.match(ran.agent, new RegExp(`\\n {2}diagnostics console unavailable: ${reason} · network unavailable: ${reason}\\n`))
    })

    test('a strict policy on a driver that collects nothing cannot pass: the test says it could not be judged', async () => {
      const ran = await run(['passing.retest.ts'], { diagnostics: { strict: { runtimeErrors: true } } })
      assert.equal(ran.result.exitCode, 2)
      const saves = onlyTest(ran.result, 'saves a task')
      assert.deepEqual([saves.status, saves.failure?.class, saves.failure?.details?.['policy']], ['error', 'reporting_failed', 'diagnostics.strict'])
      assert.match(saves.failure?.message ?? '', /^The diagnostics policy could not judge the test: .*console was unavailable: the page's driver does not collect diagnostics\.$/)
    })

    test('a run stopped while a page is slow to start its capture waits for no page, and the test is interrupted', async () => {
      const controller = new AbortController()
      const onCapture = (): void => void setTimeout(() => controller.abort('SIGINT'), 100)
      const started = performance.now()
      const ran = await run(['passing.retest.ts'], { diagnose: true, hangs: true, onCapture, signal: controller.signal, setupMs: 20_000 })
      assert.ok(performance.now() - started < 10_000, `the run ended ${Math.round(performance.now() - started)} ms after it started, not at the 20 s setup budget`)
      assert.equal(ran.result.exitCode, 130)
      const saves = onlyTest(ran.result, 'saves a task')
      assert.equal(saves.failure?.class, 'interrupted')
      const reason = 'the run was interrupted before capture started'
      assert.deepEqual(saves.diagnostics?.map((summary) => summary.console), [{ state: 'unavailable', reason }])
    })

    test('a block the run cannot read refuses the run before any test runs', async () => {
      const ran = await run(['passing.retest.ts'], { diagnostics: { strict: {} } })
      assert.equal(ran.result.exitCode, 2)
      assert.equal(ran.result.failure?.class, 'usage')
      assert.match(ran.result.failure?.message ?? '', /^RunOptions\.diagnostics has a problem: diagnostics\.strict: expected at least one of/)
      assert.equal(ran.result.files.flatMap((file) => file.tests).every((entry) => entry.status === 'not_run'), true)
    })
  })
})

describe('diagnostics sanitize', () => {
  describe('sanitizeUrl', () => {
    test('removes credentials, and replaces a query and a fragment with a mark that says one was there', () => {
      assert.equal(sanitizeUrl('https://ada:hunter2@shop.example/cart?session=abc123#pay'), 'https://shop.example/cart?…#…')
      assert.equal(sanitizeUrl('http://127.0.0.1:4173/api/tasks'), 'http://127.0.0.1:4173/api/tasks')
      assert.equal(sanitizeUrl('http://127.0.0.1:4173/'), 'http://127.0.0.1:4173/')
    })

    test('replaces each token-bearing path segment, and keeps names and short ids', () => {
      assert.equal(sanitizeUrl('https://app.example/reset/9f8e7d6c5b4a39281706f5e4/confirm'), 'https://app.example/reset/…/confirm')
      assert.equal(sanitizeUrl('https://app.example/u/550e8400-e29b-41d4-a716-446655440000'), 'https://app.example/u/…')
      assert.equal(sanitizeUrl('https://app.example/t/eyJhbGciOi.eyJzdWIiOiIx.SflKxwRJSM'), 'https://app.example/t/…')
      assert.equal(sanitizeUrl('https://app.example/tasks/42/settings'), 'https://app.example/tasks/42/settings')
    })

    test('keeps only the media type of a data address, the origin of a blob, and the scheme of anything else', () => {
      assert.equal(sanitizeUrl('data:text/html;base64,PGgxPmhpPC9oMT4='), 'data:text/html,…')
      assert.equal(sanitizeUrl('blob:http://127.0.0.1:4173/9ea7284b-70b7-436e-9a5e-cee901563b16'), 'blob:http://127.0.0.1:4173/…')
      assert.equal(sanitizeUrl('about:blank'), 'about:blank')
      assert.equal(sanitizeUrl('javascript:alert(document.cookie)'), 'javascript:…')
      assert.equal(sanitizeUrl('not a url'), '…')
    })

    test('hides a long run of digits and a long name with no extension, and keeps a file name, a version and a date', () => {
      for (const token of ['4829137465019283', 'kQzPwRtYxVbNmLsDfGhJ', 'AbCdEfGhIjKlMnOp', 'a1b2c3d4e5f6g7h8', '550e8400-e29b-41d4-a716-446655440000']) {
        assert.equal(isTokenSegment(token), true, token)
      }
      for (const name of ['jquery-3.7.1.min.js', 'index-D4f8sK2l.js', '2026-10-03T12-00-00', '2026-10-03', 'v1.2.3', 'settings', '42']) {
        assert.equal(isTokenSegment(name), false, name)
      }
      assert.equal(sanitizeUrl('https://app.example/reset/4829137465019283'), 'https://app.example/reset/…')
      assert.equal(sanitizeUrl('https://app.example/invite/kQzPwRtYxVbNmLsDfGhJ'), 'https://app.example/invite/…')
      assert.equal(sanitizeUrl('https://app.example/magic/AbCdEfGhIjKlMnOp'), 'https://app.example/magic/…')
      assert.equal(sanitizeUrl('https://cdn.example/jquery-3.7.1.min.js'), 'https://cdn.example/jquery-3.7.1.min.js')
      assert.equal(sanitizeUrl('https://app.example/assets/index-D4f8sK2l.js'), 'https://app.example/assets/index-D4f8sK2l.js')
      assert.equal(sanitizeUrl('https://app.example/backups/2026-10-03T12-00-00'), 'https://app.example/backups/2026-10-03T12-00-00')
    })

    test('reads percent-escapes before it judges a segment, and keeps a secret placeholder readable', () => {
      assert.equal(isTokenSegment('correct%20horse%20battery%20staple'), true, 'a slug of several words is hidden too')
      assert.equal(isTokenSegment('%E0%A4%A'), false, 'a broken escape is read as written')
      assert.equal(sanitizeUrl('http://app.test/echo/{{password}}?q=1'), 'http://app.test/echo/{{password}}?…')
    })
  })

  describe('sanitizeText', () => {
    test('cleans every address in free text and keeps a stack frame line and column', () => {
      const stack = 'Error: boom\n    at throwFromScript (http://127.0.0.1:4173/app.js?token=abc123:4:9)\n    at https://ada:pw@cdn.example/lib.js#v2:10:1'
      assert.equal(sanitizeText(stack), 'Error: boom\n    at throwFromScript (http://127.0.0.1:4173/app.js?…:4:9)\n    at https://cdn.example/lib.js#…:10:1')
    })

    test('never reads a port as a line', () => {
      assert.equal(sanitizeText('fetch http://127.0.0.1:5000 failed'), 'fetch http://127.0.0.1:5000/ failed')
    })

    test('takes brackets in a query and an IPv6 host as part of the address, and leaves out the bracket that closes it', () => {
      assert.equal(sanitizeText('GET http://app.test/items?ids[]=1&access_token=abc123 failed'), 'GET http://app.test/items?… failed')
      assert.equal(sanitizeText('at load (http://[::1]:4173/app.js?token=abc123:4:9)'), 'at load (http://[::1]:4173/app.js?…:4:9)')
      assert.equal(sanitizeText('at f (http://app.test/a.js?list[0]=a&token=t:1:2)'), 'at f (http://app.test/a.js?…:1:2)')
      assert.equal(sanitizeText('[see http://app.test/x?y=1].'), '[see http://app.test/x?…].')
    })
  })
})

describe('diagnostics session capture', () => {
  const identity: DiagnosticIdentity = { testId: 'a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
  const at = Date.UTC(2026, 9, 3)

  function capture(limits: Partial<DiagnosticLimits> = {}, redactor: Redactor = new Redactor(), budget?: AttemptBudget): SessionCapture {
    return new SessionCapture({ identity, budget: budget ?? new AttemptBudget({ ...defaultDiagnosticLimits, ...limits }), redactor, startedAt: at })
  }

  function feed(target: SessionCapture, observations: readonly Observation[]): void {
    for (const observation of observations) target.observe(observation)
  }

  function types(records: readonly DiagnosticRecord[], requestId: string): string[] {
    return records.flatMap((record) => ('requestId' in record && record.type !== 'console' && record.requestId === requestId ? [record.type] : []))
  }

  describe('a session capture', () => {
    test('numbers what it keeps, and correlates each hop of a redirect with the one it led to', () => {
      const session = capture()
      feed(session, [
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'hello', time: at },
        { kind: 'runtime_error', key: '1', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: at, stack: [{ line: 1, column: 2 }] },
        { kind: 'request', key: 'r#1', method: 'GET', url: 'http://app.test/redirect?x=1', time: at },
        { kind: 'response', key: 'r#1', status: 302, time: at + 2, redirectedTo: 'r#2' },
        { kind: 'finished', key: 'r#1', time: at + 2, durationMs: 2 },
        { kind: 'request', key: 'r#2', method: 'GET', url: 'http://app.test/final', time: at + 2, redirectedFrom: 'r#1' },
        { kind: 'response', key: 'r#2', status: 200, contentType: 'text/html', time: at + 4, cache: 'none', serviceWorker: false },
        { kind: 'finished', key: 'r#2', time: at + 5, durationMs: 3, transferredBytes: 512 },
      ])
      const finished = session.finish('attempt_ended', at + 10)
      const ids = finished.records.map((record) => (record.type === 'console' || record.type === 'runtime_error' ? record.id : record.requestId))
      assert.deepEqual(ids, ['c1', 'e1', 'n1', 'n1', 'n1', 'n2', 'n2', 'n2'])
      const redirect = finished.records.find((record) => record.type === 'network.response' && record.requestId === 'n1')
      assert.equal(redirect?.type === 'network.response' ? redirect.redirectedTo : undefined, 'n2')
      const next = finished.records.find((record) => record.type === 'network.request' && record.requestId === 'n2')
      assert.equal(next?.type === 'network.request' ? next.redirectedFrom : undefined, 'n1')
      assert.equal(next?.type === 'network.request' ? next.url : undefined, 'http://app.test/final')
      assert.ok(finished.records.every((record) => record.sessionId === identity.sessionId && record.attemptId === identity.attemptId))
      assert.deepEqual(finished.console, { state: 'complete', entries: 1, errors: 0, warnings: 0, runtimeErrors: 1, handledLater: 0, dropped: 0, truncated: 0, bytes: finished.console.state === 'complete' ? finished.console.bytes : 0 })
      assert.ok(finished.network.state === 'complete' && finished.network.requests === 2 && finished.network.pending === 0)
      assert.equal(finished.startedAt, new Date(at).toISOString())
      assert.equal(finished.endedAt, new Date(at + 10).toISOString())
    })

    test('keeps an HTTP error apart from a transport failure, and a cancellation apart from both', () => {
      const session = capture()
      feed(session, [
        { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/missing', time: at },
        { kind: 'response', key: 'a', status: 404, time: at },
        { kind: 'finished', key: 'a', time: at, durationMs: 1 },
        { kind: 'request', key: 'b', method: 'GET', url: 'http://127.0.0.1:9/refused', time: at },
        { kind: 'failed', key: 'b', time: at, reason: 'net::ERR_CONNECTION_REFUSED' },
        { kind: 'request', key: 'c', method: 'GET', url: 'http://app.test/left', time: at },
        { kind: 'failed', key: 'c', time: at, reason: 'net::ERR_ABORTED', canceled: true },
      ])
      const { network, records } = session.finish('attempt_ended')
      assert.ok(network.state === 'complete')
      assert.deepEqual([network.httpErrors, network.transportFailures, network.canceled], [1, 1, 1])
      assert.deepEqual(types(records, 'n1'), ['network.request', 'network.response', 'network.finished'])
      assert.deepEqual(types(records, 'n2'), ['network.request', 'network.failed'])
      const finished = records.find((record) => record.type === 'network.finished')
      assert.equal(finished?.type === 'network.finished' ? finished.transferredBytes : 'absent', undefined, 'a size the engine did not give is absent, never zero')
    })

    test('counts a failure that ends an error answer with no body once, as the HTTP error, and a rejection handled later apart', () => {
      const session = capture()
      feed(session, [
        { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/empty-404', time: at },
        { kind: 'response', key: 'a', status: 404, time: at },
        { kind: 'failed', key: 'a', time: at, reason: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' },
        { kind: 'request', key: 'b', method: 'GET', url: 'http://app.test/streaming', time: at },
        { kind: 'response', key: 'b', status: 200, time: at },
        { kind: 'failed', key: 'b', time: at, reason: 'net::ERR_CONNECTION_RESET' },
        { kind: 'runtime_error', key: '1', errorKind: 'unhandled_rejection', message: 'Uncaught (in promise) Error: late', time: at, stack: [] },
        { kind: 'runtime_error', key: '2', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: at, stack: [] },
        { kind: 'revoked', key: '1' },
      ])
      const { network, console } = session.finish('attempt_ended')
      assert.ok(network.state === 'complete' && console.state === 'complete')
      assert.deepEqual([network.httpErrors, network.transportFailures], [1, 1], 'a body cut after a 200 is still a transport failure')
      assert.deepEqual([console.runtimeErrors, console.handledLater], [1, 1])
    })

    test('marks every hop still open with how far it got and why, once, whatever ends it', () => {
      const session = capture()
      feed(session, [
        { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/sent', time: at },
        { kind: 'request', key: 'b', method: 'GET', url: 'http://app.test/answered', time: at },
        { kind: 'response', key: 'b', status: 200, time: at },
        { kind: 'request', key: 'c', method: 'GET', url: 'http://app.test/streaming', time: at },
        { kind: 'response', key: 'c', status: 200, time: at },
        { kind: 'data', key: 'c' },
      ])
      const first = session.finish('run_interrupted', at + 5)
      const pending = first.records.filter((record) => record.type === 'network.pending')
      assert.deepEqual(pending.map((record) => (record.type === 'network.pending' ? [record.requestId, record.lastState, record.reason] : [])), [
        ['n1', 'requested', 'run_interrupted'],
        ['n2', 'responded', 'run_interrupted'],
        ['n3', 'receiving', 'run_interrupted'],
      ])
      assert.equal(session.finish('attempt_ended'), first, 'the first ending stands')
    })

    test('a loss makes both kinds partial, marks open hops with it, and ends the capture at that moment', () => {
      const session = capture()
      feed(session, [
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'before', time: at },
        { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/hang', time: at },
      ])
      session.lost({ kind: 'page_crashed', reason: 'the page crashed', time: at + 3 })
      session.observe({ kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'after', time: at + 4 })
      const finished = session.finish('attempt_ended', at + 9)
      assert.ok(finished.console.state === 'partial')
      assert.equal(finished.console.reason, `the page crashed at ${new Date(at + 3).toISOString()}, and nothing after it was captured`)
      assert.ok(finished.network.state === 'partial' && finished.network.pending === 1)
      assert.deepEqual(finished.records.flatMap((record) => (record.type === 'console' ? [record.text.text] : [])), ['before'])
      const pending = finished.records.find((record) => record.type === 'network.pending')
      assert.equal(pending?.type === 'network.pending' ? pending.reason : undefined, 'page_crashed')
      assert.equal(finished.endedAt, new Date(at + 3).toISOString())
    })

    test('redacts every text before it cuts it, cleans every address, and holds back a cut that may start a secret', () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-value')
      const session = capture({ textLength: 41 }, redactor)
      const huge = `${'x'.repeat(155)}hunter2-va`
      feed(session, [
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'token hunter2-value at http://app.test/p?token=hunter2-value', time: at },
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: `${huge}lue and more`, time: at },
        { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/echo/hunter2-value?q=1', time: at },
      ])
      const { records, console } = session.finish('attempt_ended')
      const [first, second] = records.flatMap((record) => (record.type === 'console' ? [record.text] : []))
      assert.deepEqual(first, { text: 'token {{password}} at http://app.test/p?…', truncated: false, length: 41 })
      assert.equal(second?.truncated, true)
      assert.equal(second?.length, huge.length + 'lue and more'.length)
      assert.equal(second?.text.includes('hunter2'), false)
      const request = records.find((record) => record.type === 'network.request')
      assert.equal(request?.type === 'network.request' ? request.url : undefined, 'http://app.test/echo/{{password}}?…')
      assert.ok(console.state === 'complete' && console.truncated === 1, 'only the long message was cut')
    })

    test('finds a secret with quotes and backslashes, and one in a function source past any cut, before writing them', () => {
      const redactor = new Redactor()
      redactor.learn('password', 'pa"ss\\word9')
      redactor.learn('token', 'SECRETSECRETSECRET20')
      const session = capture({}, redactor)
      const objectText = '{short: "pa"ss\\word9"}'
      const functionSource = `() => "${'z'.repeat(63)}SECRETSECRETSECRET20"`
      feed(session, [
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: objectText, time: at },
        { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: functionSource, time: at },
      ])
      const texts = session.finish('attempt_ended').records.flatMap((record) => (record.type === 'console' ? [record.text.text] : []))
      assert.deepEqual(texts, ['{short: "{{password}}"}', `() => "${'z'.repeat(63)}{{token}}"`])
      assert.equal(JSON.stringify(texts).includes('ss\\\\word9'), false, 'not even in its escaped form')
    })

    test('drops what arrives past the entry limit, counts it, and makes the kind partial', () => {
      const session = capture({ consoleEntries: 2 })
      for (let index = 0; index < 5; index += 1) session.observe({ kind: 'console', consoleType: 'log', level: 'error', origin: 'page', text: `m${index}`, time: at })
      const { console, records } = session.finish('attempt_ended')
      assert.ok(console.state === 'partial')
      assert.deepEqual([console.entries, console.errors, console.dropped], [2, 2, 3])
      assert.equal(console.reason, "3 messages over the attempt's limits were dropped")
      assert.deepEqual(records.map((record) => (record.type === 'console' ? record.id : '')), ['c1', 'c2'])
    })

    test('keeps a hop only while the attempt can hold its later records, so a kept hop never loses its response', () => {
      const budget = new AttemptBudget({ ...defaultDiagnosticLimits, networkBytes: 12_000 })
      const session = capture({}, new Redactor(), budget)
      for (let index = 0; index < 10; index += 1) session.observe({ kind: 'request', key: `k${index}`, method: 'GET', url: `http://app.test/${index}`, time: at })
      for (let index = 0; index < 10; index += 1) {
        session.observe({ kind: 'response', key: `k${index}`, status: 200, statusText: 'OK'.repeat(200), contentType: 'text/plain', time: at })
        session.observe({ kind: 'failed', key: `k${index}`, time: at, reason: 'net::ERR_FAILED'.repeat(30), blocked: 'other'.repeat(30) })
      }
      const { network, records } = session.finish('attempt_ended')
      assert.ok(network.state === 'partial' && network.dropped > 0 && network.requests > 0, JSON.stringify(network))
      assert.ok(network.bytes <= 12_000, `the artifact holds ${network.bytes} bytes`)
      for (const record of records) if (record.type === 'network.request') assert.deepEqual(types(records, record.requestId), ['network.request', 'network.response', 'network.failed'])
    })

    test('shares the attempt limits between its sessions', () => {
      const budget = new AttemptBudget({ ...defaultDiagnosticLimits, requests: 3 })
      const one = capture({}, new Redactor(), budget)
      const two = capture({}, new Redactor(), budget)
      for (let index = 0; index < 2; index += 1) {
        one.observe({ kind: 'request', key: `a${index}`, method: 'GET', url: 'http://app.test/a', time: at })
        two.observe({ kind: 'request', key: `b${index}`, method: 'GET', url: 'http://app.test/b', time: at })
      }
      const first = one.finish('attempt_ended').network
      const second = two.finish('attempt_ended').network
      assert.equal((first.state === 'complete' || first.state === 'partial' ? first.requests : 0) + (second.state === 'complete' || second.state === 'partial' ? second.requests : 0), 3)
      assert.equal(budget.requests, 3)
    })

    test('counts an event it could not read and says so', () => {
      const session = capture()
      session.unreadable('response')
      session.unreadable('console')
      const { console, network } = session.finish('attempt_ended')
      assert.deepEqual([console.state === 'partial' ? console.reason : '', network.state === 'partial' ? network.reason : ''], ['1 console event from the browser could not be read', '1 network event from the browser could not be read'])
    })
  })

  test("a session capture counts an unreadable Playwright event, and requests past its collector's limit, under the kind each belongs to", () => {
    const networkCapture = capture()
    networkCapture.unreadable('response')
    networkCapture.limited('request', 2)
    const fromNetwork = networkCapture.finish('attempt_ended', at + 1000)
    assert.ok(fromNetwork.network.state === 'partial', `the network is not complete: ${JSON.stringify(fromNetwork.network)}`)
    assert.equal(fromNetwork.network.reason, "1 network event from the browser could not be read; 2 requests over the collector's tracking limit were dropped")
    assert.equal(fromNetwork.network.dropped, 2)
    assert.equal(fromNetwork.console.state, 'complete', JSON.stringify(fromNetwork.console))
    const consoleCapture = capture()
    consoleCapture.unreadable('pageerror')
    const fromConsole = consoleCapture.finish('attempt_ended', at + 1000)
    assert.ok(fromConsole.console.state === 'partial' && fromConsole.console.reason === '1 console event from the browser could not be read', JSON.stringify(fromConsole.console))
    assert.equal(fromConsole.network.state, 'complete', JSON.stringify(fromConsole.network))
  })

  test('an unreadable event of a kind Retest does not know leaves neither kind complete', () => {
    const session = capture()
    session.unreadable('Browser.somethingNew')
    const finished = session.finish('attempt_ended', at + 1000)
    assert.ok(finished.console.state === 'partial' && finished.network.state === 'partial', JSON.stringify(finished))
  })
})
