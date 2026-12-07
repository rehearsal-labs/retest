import type { FailureDetail } from '../../protocol/failures.ts'
import type { NavigationCause } from '../../protocol/page-facts.ts'
import type { TestResult } from '../../protocol/result.ts'
import type { EventOfType } from '../../reporters/run-record.ts'
import type { Style } from '../../reporters/style.ts'
import type { RunTargets } from '../../reporters/targets.ts'
import type { Look, TimelineEntry, TimelineEvent } from './looks.ts'
import { join } from 'node:path'
import { describeConsole, describeNetwork } from '../../diagnostics/report.ts'
import { describeEvaluation, evaluationDetails } from '../../evaluation/report.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { ruleOf, ruleTitle } from '../../protocol/rules.ts'
import { nativeExecutorWords, nativePlatformWords } from '../../reporters/native-identity.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'
import { formatLocation } from '../../protocol/location.ts'
import { describeRawAccess, passedWithRawAccess, rawAccessTitle, rawPassMark, rawPassWords } from '../../protocol/raw-access.ts'
import { isWarned, testWarning } from '../../protocol/warnings.ts'
import { actionNotes, describeWrittenAction, type ActionEvent } from '../../reporters/actions.ts'
import { describeDialog, describePopupClosed, describePopupOpened } from '../../reporters/dialogs-popups.ts'
import { describeRouteChange } from '../../reporters/routes.ts'
import { describeCleanup, describeDownload, describeInboxRead, describeLeaseExpired, describeLocks, describeLooksCount, describePage, describePreparation, describeResources, describeSessions, describeSessionsReleased, describeStateEvent, formatDuration, messageLines, plural, printable, statusLabel, testTitle } from '../../reporters/format.ts'
import { describeLeaseParts } from '../../runner/resources.ts'
import { describeHostCheck, hostCheckPage } from '../../reporters/host-checks.ts'
import { visibleLength } from '../../reporters/style.ts'
import { describeVariant } from '../../reporters/targets.ts'
import { describeObserved, timelineEntries } from './looks.ts'

export type TimelineOptions = { style: Style; runFolder: string; targets: RunTargets }

const timeWidth = 9

/** An entry's first line, and the lines under it. */
type Described = [string, ...string[]]

/**
 * One test's events as lines, in order: steps, actions, navigations, checks, host checks and evidence, each at its
 * time since the test started. The looks an assertion took are shown under it. A navigation names the page's title
 * and what started it, when the run recorded them. A test with a variant names it, and each line about a page names
 * its app.
 *
 * @example stdout.write(renderTimeline(test, events, { style, runFolder, targets }))
 */
export function renderTimeline(test: TestResult, events: TimelineEvent[], options: TimelineOptions): string {
  const { style } = options
  const label = describeVariant(test.variant, options.targets)
  const variant = label === undefined ? '' : `  ${style.cyan(label)}`
  const heading = `  ${style.bold(testTitle(test.file, test.name, test.describePath))}${variant}  ${style.dim(formatLocation(test.location))}`
  const hostChecks = test.hostChecks === undefined || test.hostChecks.length === 0 ? [] : [plural(test.hostChecks.length, 'host check')]
  // A skipped test never ran, so it has no time and no checks to show; the host checks keyed to it are still named. A
  // test that passed with a warning says so, and its warnings follow in one place: its rule's line by line, then its
  // advisory AI checks'.
  const status = isWarned(test) ? style.yellow('Passed with a warning') : passedWithRawAccess(test) ? style.yellow('Passed with raw access') : statusLabel(test.status)
  const facts = test.status === 'skipped' ? [status, ...hostChecks] : [status, formatDuration(test.durationMs), plural(test.assertionCount, 'check'), ...hostChecks]
  const summary = `  ${facts.join(' · ')}`
  const rule = isWarned(test) ? testWarning(test) : undefined
  const ruleLines = rule === undefined ? [] : messageLines(rule.message).map((line, index) => `  ${index === 0 ? style.bold(style.yellow(line)) : style.yellow(line)}`)
  const advisory = isWarned(test) ? (test.evaluations ?? []).flatMap((record) => (record.warning === undefined ? [] : [`  ${style.yellow('!')} ${printable(record.warning)}`])) : []
  // Lane D9: a test that used raw Playwright access, whatever its status, and what it lost.
  const raw = test.rawAccess === undefined ? [] : [`  ${style.yellow(rawPassMark)} ${style.yellow(rawAccessTitle)}  ${style.dim(describeRawAccess(test.rawAccess))}`]
  const warned = [...ruleLines, ...advisory, ...raw]
  const start = events[0]?.elapsedMs ?? 0
  const stepNames = new Map<string, string>()
  let depth = 0
  const lines = [heading, summary, ...warned, '']
  // A popup's steps are the popup's own, so a test that was given one names the app of every line, as a variant does.
  const popups = events.some((event) => event.type === 'popup.opened')
  for (const entry of timelineEntries(events)) {
    const event = entry.kind === 'event' ? entry.event : entry.last
    if (event.type === 'step.finished') depth = Math.max(0, depth - 1)
    const time = style.dim(formatDuration(event.elapsedMs - start).padStart(timeWidth))
    const app = (test.variant !== undefined || popups) && isPageEvent(event) && event.session !== undefined ? `${style.cyan(event.session)}  ` : ''
    const [first, ...details] = entry.kind === 'event' ? describe(entry, stepNames, options) : [describeLooks(entry.looks, entry.last)]
    const indent = `  ${' '.repeat(timeWidth)}  ${'  '.repeat(depth)}${' '.repeat(visibleLength(app) + 2)}`
    lines.push(`  ${time}  ${'  '.repeat(depth)}${app}${first}`, ...details.map((detail) => `${indent}${style.dim(detail)}`))
    if (event.type === 'step.started') {
      stepNames.set(event.stepId, event.name)
      depth++
    }
  }
  if (events.length === 0) lines.push(style.dim('  No events were recorded for this test.'))
  return `${lines.join('\n')}\n`
}

function isPageEvent(event: TimelineEvent): boolean {
  switch (event.type) {
    case 'action.completed':
    case 'action.failed':
    case 'navigation':
    case 'observation':
    case 'host_check.passed':
    case 'host_check.failed':
    case 'diagnostics.started':
    case 'diagnostics.finished':
    case 'recording.started':
    case 'recording.finished':
    case 'capture.withheld':
    case 'capture.resumed':
    case 'capture.native_entry':
    case 'dialog':
    case 'popup.opened':
    case 'popup.closed':
    case 'capture.masked_entry':
    case 'download':
    case 'baseline.written':
    case 'route':
      return true
    default:
      return false
  }
}

function typed(event: { secret?: string; valueLength?: number }): string {
  if (event.secret !== undefined) return `, ${secretPlaceholder(event.secret)}`
  return event.valueLength === undefined ? '' : `, ${plural(event.valueLength, 'character')}`
}

type EventEntry = Extract<TimelineEntry, { kind: 'event' }>

function describe(entry: EventEntry, stepNames: Map<string, string>, options: TimelineOptions): Described {
  const { style } = options
  const { event } = entry
  switch (event.type) {
    case 'native.started':
      return [`${event.product} on ${nativePlatformWords(event.identity)}`, `session ${event.sessionId}`, `${event.identity.app.bundleId} · build ${event.identity.app.build ?? 'unavailable'} · sha256 ${event.identity.app.sha256}`, nativeExecutorWords(event.identity)]
    case 'native.ended':
      return ['native session ended', ...(event.unknownOutcomes.length === 0 ? [] : [`${event.unknownOutcomes.length} unknown outcomes were retained`])]
    case 'test.started':
      return ['started']
    case 'lock.acquired':
      return [describeLocks(event)]
    case 'session.reserved':
      return [describeSessions(event)]
    case 'session.released':
      return [describeSessionsReleased(event)]
    case 'resource.acquired':
      return [describeResources(event)]
    case 'lease.taken':
      return [style.dim(`lease taken: ${describeLeaseParts(event.lease.covers, event.variant)}`)]
    case 'lease.expired':
      return [describeLeaseExpired(event)]
    case 'preparation.finished':
      return [describePreparation(event.preparation)]
    case 'cleanup.finished':
      return [describeCleanup(event.cleanup)]
    case 'step.started':
      return [`${style.marks.step} ${event.name}`]
    case 'step.finished': {
      const mark = event.status === 'passed' ? style.green(style.marks.passed) : style.red(style.marks.failed)
      return [`${mark} ${stepNames.get(event.stepId) ?? event.stepId}  ${style.dim(formatDuration(event.durationMs))}`]
    }
    case 'action.completed':
    case 'action.failed': {
      const text = `${describeAction(event)}  ${style.dim(formatDuration(event.durationMs))}`
      return [event.type === 'action.failed' ? `${style.red(style.marks.failed)} ${text}  ${style.red(event.failure.class)}${ruleNamed(event.failure)}` : text]
    }
    case 'navigation':
      return [style.dim(describeNavigation(event))]
    case 'host_check.passed':
      return [`${style.green(style.marks.passed)} host check ${describeHostCheck(event.check)}  ${style.dim(hostCheckFacts(event))}`]
    case 'host_check.failed':
      return [
        `${style.red(style.marks.failed)} host check ${describeHostCheck(event.check)}  ${style.dim(hostCheckFacts(event))}  ${style.red(event.failure.class)}`,
        `page ${hostCheckPage(event.check, event.actual)}`,
      ]
    case 'state.saved':
    case 'state.restored':
      return [describeStateEvent(event)]
    case 'assertion.passed':
    case 'assertion.failed': {
      const [line, ...details] = describeAssertion(event, entry.looks, style)
      return [line, ...details, ...(event.attachments ?? []).map((attachment) => `${attachment.name} ${join(options.runFolder, attachment.path)}`)]
    }
    case 'evidence.captured':
      return [describeScreenshot(event, options)]
    case 'evidence.failed':
      return [style.yellow(`screenshot not saved: ${event.message}`)]
    case 'evaluation.finished':
      return describeEvaluationEvent(event, options)
    case 'inbox.read': {
      const text = `${describeInboxRead(event)}  ${style.dim(formatDuration(event.waitedMs))}`
      return [event.failure === undefined ? text : `${style.red(style.marks.failed)} ${text}  ${style.red(event.failure.class)}`]
    }
    case 'dialog':
      return [event.by === 'test' ? describeDialog(event) : style.yellow(describeDialog(event))]
    case 'popup.opened':
      return [describePopupOpened(event), `session ${event.popupSessionId}`]
    case 'popup.closed':
      return [style.yellow(describePopupClosed(event))]
    case 'download': {
      const file = event.path === undefined ? [] : [`file ${join(options.runFolder, event.path)}`]
      if (event.state === 'completed') return [describeDownload(event), ...file]
      if (event.failure === undefined) return [style.yellow(describeDownload(event))]
      return [`${style.red(style.marks.failed)} ${describeDownload(event)}  ${style.red(event.failure.class)}`]
    }
    case 'route':
      return [event.failure === undefined ? describeRouteChange(event) : `${style.red(style.marks.failed)} ${describeRouteChange(event)}  ${style.red(event.failure.class)}`]
    case 'diagnostics.started':
      return [style.dim('diagnostics capture started')]
    case 'diagnostics.finished':
      return [style.dim(`diagnostics ${describeConsole(event.diagnostics.console)} · ${describeNetwork(event.diagnostics.network)}`)]
    case 'recording.started':
      return [`recording ${event.number} started: ${event.source}, ${event.mode}, ${event.fps} fps`, `session ${event.sessionId}`, `output ${join(options.runFolder, event.path)}`]
    case 'recording.finished': {
      const record = event.recording
      return [`recording ${record.sequence} ${record.status}${record.removed === undefined ? '' : ', removed after the attempt passed'}`, `session ${record.sessionId}`, ...record.gaps.map(gap => `${gap.code}: ${gap.message}`), ...(record.path === undefined ? [] : [`video ${join(options.runFolder, record.path)}`]), ...(record.partialPath === undefined ? [] : [`partial file ${join(options.runFolder, record.partialPath)}`])]
    }
    case 'media.started':
      return [`media started: pid ${event.media.pid}, start ${event.media.start}, protocol ${event.media.protocol}`]
    case 'media.failed':
      return [style.yellow(`media setup failed: ${event.code}: ${event.message}`)]
    case 'media.lost':
      return [style.yellow(`media lost: pid ${event.pid}, ${event.recordings} recordings, exit ${event.exit.code ?? event.exit.signal ?? 'unknown'}${event.restart ? ', replacement allowed' : ', no replacement allowed'}`)]
    case 'media.closed':
      return [`media closed: pid ${event.pid}${event.forced ? ', forced' : ''}`, ...(event.problems ?? [])]
    case 'media.leftovers':
      return [`media leftovers from ${event.previousRunId}: ${event.status}, ${event.removed.length} removed, ${event.skipped} skipped`, event.reference]
    case 'baseline.written':
      return [`baseline ${event.replaced ? 'replaced' : 'written'} for ${JSON.stringify(event.name)}: ${event.path}`, `${event.width} by ${event.height} pixels${event.scale === undefined ? '' : ` at scale ${event.scale}`}, from look ${event.observationId}`]
    case 'capture.withheld':
      return [style.yellow(`capture withheld for ${secretPlaceholder(event.secret)}: ${event.cause}`), `session ${event.sessionId}, from ${event.fromUs} us`, ...(event.exposedFromUs === undefined ? [] : [`possible exposure from ${event.exposedFromUs} us`])]
    case 'capture.resumed':
      return [`capture resumed for ${secretPlaceholder(event.secret)}: ${event.reason ?? event.endedBy}`, `session ${event.sessionId}, withheld from ${event.fromUs} to ${event.untilUs} us`]
    case 'capture.native_entry':
      return [`${event.branch}: ${secretPlaceholder(event.secret)}`, `session ${event.sessionId}, at ${event.atUs} us`]
    case 'capture.masked_entry':
      return [`capture continued during masked entry of ${secretPlaceholder(event.secret)}`, `session ${event.sessionId}, at ${event.atUs} us`, ...(event.readBack === undefined ? [] : ['secure masked read-back: length_matched'])]
    case 'artifact.removal_requested':
      return [`retention removal requested: ${event.kind} ${event.path}`, `${event.reason}, ${event.moment}, ${event.bytes} bytes`]
    case 'artifact.removed':
      return [`retention removed: ${event.kind} ${event.path}`, `${event.reason}, ${event.moment}, ${event.bytes} bytes`]
    case 'artifact.removal_failed':
      return [style.yellow(`retention removal failed: ${event.kind} ${event.path}`), `${event.reason}, ${event.moment}: ${event.message}`]
    case 'test.finished': {
      const duration = event.status === 'not_run' || event.status === 'skipped' ? '' : `  ${style.dim(formatDuration(event.durationMs))}`
      const rawPassed = event.status === 'passed' && event.rawAccess !== undefined
      const ended = testWarning(event) !== undefined ? style.yellow('passed with a warning') : rawPassed ? style.yellow(rawPassWords) : statusLabel(event.status).toLowerCase()
      return [`${ended}${duration}`]
    }
  }
}

// A screenshot: its file, then, as far as its event says, what took it and the session and look it came from. A run
// recorded before screenshots named them shows the file alone.
function describeScreenshot(event: EventOfType<'evidence.captured'>, options: TimelineOptions): string {
  const facts = [
    ...(event.source === undefined ? [] : [event.source]),
    ...(event.sessionId === undefined ? [] : [`session ${event.sessionId}`]),
    ...(event.observationId === undefined ? [] : [`look ${event.observationId}`]),
  ]
  const shown = `screenshot ${join(options.runFolder, event.path)}`
  return facts.length === 0 ? shown : `${shown}  ${options.style.dim(facts.join(', '))}`
}

// An AI check: its verdict, the judge and model that answered, then its criteria, what the judge said and its evidence.
function describeEvaluationEvent(event: EventOfType<'evaluation.finished'>, options: TimelineOptions): Described {
  const { style } = options
  const { evaluation } = event
  const mark = evaluation.verdict === 'pass' ? style.green(style.marks.passed) : evaluation.mode === 'advisory' ? style.yellow('!') : style.red(style.marks.failed)
  const failed = evaluation.failure === undefined ? '' : `  ${style.red(evaluation.failure.class)}`
  const details = evaluationDetails(evaluation, options.runFolder).map(({ label, value }) => `${label.toLowerCase()} ${value}`)
  return [`${mark} AI check ${describeEvaluation(evaluation)}  ${style.dim(formatDuration(evaluation.durationMs))}${failed}`, ...details]
}

function describeAction(event: ActionEvent): string {
  const target = event.locator === undefined ? '' : ` ${describeLocator(event.locator)}`
  const notes = actionNotes(event).map((note) => `, ${note}`)
  const page = event.command === 'goto' && event.pageUrl !== undefined ? ` → ${printable(event.pageUrl)}` : ''
  return `${describeWrittenAction(event) ?? `${event.command}${target}`}${typed(event)}${notes.join('')}${page}`
}

const causes: Record<NavigationCause, string> = { goto: 'by goto', action: 'by an action', page: 'by the page' }

// A run from before titles and causes has neither, and the line claims neither.
function describeNavigation(event: EventOfType<'navigation'>): string {
  const cause = event.cause === undefined ? '' : `, ${causes[event.cause]}`
  return `navigated to ${describePage(event.url, event.title)}${cause}`
}

type AssertionEvent = EventOfType<'assertion.passed'> | EventOfType<'assertion.failed'>

// A locator assertion's looks go on the line under it, ending with the one its verdict rested on. A pass the test
// file's process judged alone, on a value only it holds, says so.
function describeAssertion(event: AssertionEvent, looks: readonly Look[], style: Style): Described {
  const passed = event.type === 'assertion.passed'
  const mark = passed ? style.green(style.marks.passed) : style.red(style.marks.failed)
  const target = event.locator === undefined ? '' : ` ${describeLocator(event.locator)}`
  const unanswered = event.unanswered ?? 0
  const facts = [
    formatDuration(event.durationMs),
    ...(looks.length === 0 && unanswered === 0 ? [plural(event.attempts, 'look')] : []),
    ...(event.soft === true ? ['soft'] : []),
    ...(passed && event.judgedBy === 'child' ? ['reported by the test file'] : []),
  ]
  const failed = event.type === 'assertion.failed' ? `  ${style.red(event.failure.class)}${ruleNamed(event.failure)}` : ''
  const line = `${mark} ${event.matcher}${target}  ${style.dim(facts.join(', '))}${failed}`
  if (looks.length === 0 && unanswered === 0) return [line]
  const looked = describeLooksCount(unanswered > 0 ? event.attempts : looks.length, unanswered)
  if (looks.length === 0) return [line, looked]
  const named = looks.find((look) => look.observationId === event.observationId)
  if (event.observationId === undefined) return [line, `${looked}, last ${describeLook(looks.at(-1))}`]
  const verdict = `${passed ? 'passed' : 'failed'} on ${named === undefined ? event.observationId : describeLook(named)}`
  return [line, `${looked}, ${verdict}`]
}

function describeLook(look: Look | undefined): string {
  return look === undefined ? '' : `${look.observationId}: ${describeObserved(look.observed)}`
}

// Looks no assertion claimed, such as those of a check the run stopped while it looked.
function describeLooks(looks: readonly Look[], last: Look): string {
  const looked = `looked at ${describeLocator(last.locator)}`
  return looks.length === 1 ? `${looked}, ${describeLook(last)}` : `${looked} ${plural(looks.length, 'time')}, last ${describeLook(last)}`
}

function hostCheckFacts(event: EventOfType<'host_check.passed'> | EventOfType<'host_check.failed'>): string {
  return `${formatDuration(event.durationMs)}, ${plural(event.attempts, 'look')}`
}

// The rule a failed step's refusal names, after its class, as "  R7 real-input" (lane C4), or nothing.
function ruleNamed(failure: { readonly details?: Record<string, FailureDetail> | undefined }): string {
  const rule = ruleOf(failure)
  return rule === undefined ? '' : `  ${ruleTitle(rule)}`
}
