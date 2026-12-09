import type { TestStatus } from '../protocol/events.ts'
import type { EvidenceGap, EvidenceStatus, RunEvidenceStatus } from '../protocol/recording.ts'
import type { RunResult } from '../protocol/result.ts'
import type { ChildOutput } from '../runner/contract.ts'
import type { Reporter } from './reporter.ts'
import { diagnosticsLocation, diagnosticsTotals } from '../diagnostics/report.ts'
import { countEvaluations } from '../evaluation/report.ts'
import { formatLine } from '../protocol/location.ts'
import { describeRawAccess, passedWithRawAccess, rawAccessTitle, rawPassedSentence, rawPassMark, rawPassWords, type RawAccessRecord } from '../protocol/raw-access.ts'
import { variantKey } from '../protocol/variant.ts'
import { countRuleWarned, isWarned, proofNote, testWarning, type TestWarning } from '../protocol/warnings.ts'
import { describeActionCall, unguardedNote, type ActionEvent } from './actions.ts'
import { createChildEcho } from './child-output.ts'
import {
  describeFileProblem,
  failureCards,
  fileProblemCounts,
  notRunReason,
  runFailureToShow,
  testsNotRun,
} from './failure-card.ts'
import {
  countParts,
  describeAppEvent,
  describeBaselinesWritten,
  describeBorrowedSetup,
  describeHolders,
  describeLeaseExpired,
  describeLocks,
  describeNarrowed,
  describeNeverMatched,
  describeResources,
  describeSessions,
  describeStateEvent,
  failureLabel,
  formatDetail,
  formatDuration,
  messageLines,
  runNotes,
  testsAndSetups,
  testsRows,
  testTitle,
  titleWithin,
  totalTests,
  type BaselineFlags,
} from './format.ts'
import { countHostChecks } from './host-checks.ts'
import { renderCard, saysAgain } from './human-card.ts'
import { RunRecord, type EventOfType, type TestRecord } from './run-record.ts'
import { createStyle, visibleLength, type Marks, type Style, type Writer } from './style.ts'
import { nativePlatformWords } from './native-identity.ts'
import {
  acrossTargets,
  describeBrowser,
  describeNotEnforced,
  describeProxy,
  runTargets,
  targetSummaries,
  unenforcedTargets,
  variantLabel,
  type RunTargets,
  type TargetSummary,
} from './targets.ts'

export type HumanReporterOptions = {
  stdout: Writer
  stderr: Writer
  color: boolean
  /** The marks the terminal draws for a pass and a failure; the glyphs when absent. */
  marks?: Marks
  /** The run folder as the person gave it, used in printed paths and commands. */
  runFolder: string
  /** A merge replays the shares' events and starts no browser, so it prints no browser's start line. */
  merged?: boolean
}

/** The terminal report for a person. It also echoes the test files' own output. */
export type HumanReporter = Reporter & { onOutput(output: ChildOutput): void }

/**
 * Prints each test as it finishes, then one card per failure and a summary. Servers, browsers and sign-in states
 * get one quiet line each, and a state's contents never appear.
 *
 * @example runFiles(options, [createHumanReporter({ stdout, stderr, color: true, runFolder })])
 */
export function createHumanReporter(options: HumanReporterOptions): HumanReporter {
  const style = createStyle(options.color, options.marks)
  const record = new RunRecord()
  const echo = createChildEcho({ stdout: options.stdout, stderr: options.stderr, style })
  const write = (text: string): void => {
    options.stdout.write(text)
  }
  let headed = false
  const checks: CheckCounts = { passed: 0, failed: 0 }
  const shownGaps = new Set<string>()
  const gapKey = (attemptId: string, gap: EvidenceGap): string => JSON.stringify([attemptId, gap.code, gap.app, gap.sessionId, gap.message])
  // The targets change only when the record gains a test, a browser or a native app, so a finished test reads every
  // test of the run again only then.
  let known: { key: string; targets: RunTargets } | undefined
  const currentTargets = (): RunTargets => {
    const key = `${record.tests.size} ${record.browsers.length} ${record.natives.length}`
    if (known?.key !== key) known = { key, targets: runTargets(record) }
    return known.targets
  }

  const head = (): void => {
    if (headed) return
    headed = true
    const version = record.started === undefined ? '' : ` ${record.started.retestVersion}`
    const compatibility = record.started?.options.playwright === true ? ', playwright compatibility' : ''
    const shown = record.browser?.app === undefined ? record.browser : undefined
    const several = shown?.instances === undefined ? '' : ` · ${shown.instances} browsers`
    const browser = shown === undefined ? '' : `  ${style.dim(`${describeBrowser(shown)}${several}`)}`
    write(`\n  ${style.bold('retest')}${version}${compatibility}${browser}\n`)
  }

  return {
    name: 'human',
    onEvent(event) {
      record.add(event)
      switch (event.type) {
        case 'native.started':
          write(`  ${style.dim(`${event.product} on ${nativePlatformWords(event.identity)}`)}\n`)
          if (event.identity.device?.replaced !== undefined) write(`  ${style.yellow(`Retest deleted its kept simulator and made a new one: ${event.identity.device.replaced}`)}\n`)
          break
        case 'browser.started': {
          // A target's further browsers are in the events; its first line says how many there are.
          if (event.instance !== undefined) return
          const inHeader = !headed && event.app === undefined
          head()
          if (!inHeader && options.merged !== true) write(`  ${style.dim(browserLine(event))}\n`)
          return
        }
        case 'app.started':
        case 'app.reused':
          head()
          write(`  ${style.dim(`${event.app}  ${describeAppEvent(event)}`)}\n`)
          return
        case 'app.failed':
          head()
          write(`  ${style.red(style.marks.failed)} ${event.app}  ${style.dim(describeAppEvent(event))}\n`)
          return
        case 'collection.completed':
          head()
          if (event.tests.length > 0) write(`\n  ${style.bold(event.file)}  ${style.dim(testsAndSetups(event.tests))}\n`)
          return
        case 'collection.failed':
          head()
          write(`\n  ${style.red(style.marks.failed)} ${style.bold(event.file)}  ${style.dim(describeFileProblem('collection'))}\n`)
          return
        case 'file.failed':
          head()
          write(`  ${style.red(style.marks.failed)} ${style.bold(event.file)}  ${style.dim(describeFileProblem('process'))}\n`)
          return
        case 'test.finished': {
          head()
          const test = record.test(event.testId, event.variantKey, event.repeat)
          write(testLines(event, test, { style, targets: currentTargets() }))
          if (event.evidenceStatus?.state === 'partial' || event.evidenceStatus?.state === 'unavailable') {
            for (const gap of event.evidenceStatus.gaps ?? []) shownGaps.add(gapKey(event.attemptId, gap))
          }
          // Its lines are written, and only a test the end of the run makes a card for is read again.
          record.release(event)
          return
        }
        case 'assertion.passed':
        case 'assertion.failed': {
          // Counted as the record keeps a test's checks: one whose test no collection or start described is not, nor a setup's.
          const test = record.test(event.testId, event.variantKey, event.repeat)
          if (test !== undefined && test.setup !== true) checks[event.type === 'assertion.passed' ? 'passed' : 'failed'] += 1
        }
      }
    },
    onOutput(output) {
      echo.push(output)
    },
    onRunEnd(result, context) {
      if (context?.redactEvent !== undefined) record.redactKept(context.redactEvent)
      echo.flush()
      head()
      const { runFolder } = options
      const rootDir = record.started?.rootDir
      const targets = runTargets(record, result)
      for (const card of failureCards(result, { record, runFolder, targets })) {
        write(`\n${renderCard(card, { style, runFolder, rootDir, redact: context?.redactText })}`)
      }
      write(notRunLines(result, targets, style))
      write(runFailureLines(result, style))
      // A cut-off recording's gaps exist only in the rebuilt result. Print those too, without repeating
      // reasons already shown under a finished test, and retain the attempt and app they belong to.
      for (const file of result.files) for (const test of file.tests) {
        const gaps = [...(test.evidenceStatus?.gaps ?? []), ...(test.recordings ?? []).flatMap(recording => recording.gaps)]
          .filter(gap => {
            const key = gapKey(test.attemptId, gap)
            if (shownGaps.has(key)) return false
            shownGaps.add(key)
            return true
          })
        if (gaps.length > 0) {
          const variant = variantLabel(test.variant, targets)
          write(`\n  ${style.yellow('!')} ${test.file} › ${test.name}${variant === undefined ? '' : ` [${variant}]`}\n`)
          write(gapLines(gaps, style))
        }
      }
      if ((result.evidenceStatus?.gaps?.length ?? 0) > 0) {
        write(`\n  ${style.yellow('!')} Run evidence\n${gapLines(result.evidenceStatus?.gaps ?? [], style)}`)
      }
      if (result.narrowed !== undefined) write(`\n  ${style.yellow('!')} ${describeNarrowed(result.narrowed)}\n`)
      write(notEnforcedBlock(result, style))
      write(warningBlock(result, targets, style))
      write(rawPassBlock(result, targets, style))
      if (result.shard !== undefined && totalTests(result.counts) === 0 && result.exitCode === 0) write(`\n  Share ${result.shard.current}/${result.shard.total} has no tests to run.\n`)
      write(summaryLines(result, { checks, targets, runFolder, style, flags: record.started?.options }))
    },
  }
}

// The browser of a run with no config has no app or target; a browser a config started names the one it serves, and the
// proxy its pages go through. The line says what happened, at the run's indent beside the app lines: a browser
// may start before any file is collected, and the tests after it are not all the ones that ran in it.
function browserLine(browser: EventOfType<'browser.started'>): string {
  const { app, target } = browser
  const described = describeBrowser(browser)
  const several = browser.instances === undefined ? '' : ` · ${browser.instances} browsers`
  if (app === undefined || target === undefined) return `started ${described}${several}`
  const proxy = target.proxy === undefined ? '' : ` · ${describeProxy(target.proxy)}`
  return `started ${variantKey({ [app]: target.name })}  ${described}${proxy}${several}`
}

type LineContext = { style: Style; targets: RunTargets }

function testLines(event: EventOfType<'test.finished'>, test: TestRecord | undefined, context: LineContext): string {
  const { style } = context
  const marks: Record<TestStatus, string> = {
    passed: style.green(style.marks.passed),
    failed: style.red(style.marks.failed),
    error: style.red(style.marks.failed),
    not_run: style.dim('-'),
    inconclusive: style.yellow('?'),
    skipped: style.dim('○'),
    unsteady: style.yellow('~'),
  }
  const name = test === undefined ? event.testId : titleWithin(test.name, test.describePath)
  const setup = test?.setup === true ? ` ${style.dim('(setup)')}` : ''
  const repeat = event.repeat === undefined ? '' : ` ${style.dim(`(repeat ${event.repeat})`)}`
  const label = variantLabel(test?.variant, context.targets)
  const variant = label === undefined ? '' : `  ${style.cyan(label)}`
  // An advisory AI check that did not pass is a warning, shown whatever the test's status, beside its rule's warning.
  const ruleWarning = testWarning(event)
  const advisory = (test?.events ?? []).flatMap((noted) => (noted.type === 'evaluation.finished' && noted.attemptId === event.attemptId && noted.evaluation.warning !== undefined ? [noted.evaluation.warning] : []))
  // A test that passed with a warning of either kind never reads as a clean pass: its mark is a warning's, and the
  // warnings follow, in one place.
  const warned = event.status === 'passed' && (ruleWarning !== undefined || advisory.length > 0)
  // A test that passed with raw access and no warning has a mark of its own, never a clean pass's tick.
  const rawPassed = event.status === 'passed' && event.rawAccess !== undefined && !warned
  const mark = warned ? style.yellow('!') : rawPassed ? style.yellow(rawPassMark) : marks[event.status]
  const warnedWord = warned ? `  ${style.yellow('passed with a warning')}` : rawPassed ? `  ${style.yellow(rawPassWords)}` : ''
  const ran = event.status === 'not_run' ? 'not run' : event.status === 'skipped' ? 'skipped' : formatDuration(event.durationMs)
  const retry = test?.started?.attemptId === event.attemptId ? test.started.retry : undefined
  const after = retry === undefined ? ran : `retry ${retry} · ${ran}`
  const unsteady = event.status === 'unsteady' ? `  ${style.yellow('unsteady')}` : ''
  const borrowed = test?.setupFor === undefined || event.status === 'not_run' ? [] : [describeBorrowedSetup(test.name, test.file, test.setupFor)]
  const states = (test?.events ?? []).flatMap((noted) => {
    if ((noted.type === 'state.saved' || noted.type === 'state.restored') && noted.attemptId === event.attemptId) return [describeStateEvent(noted)]
    if (noted.type === 'session.reserved' && noted.attemptId === event.attemptId) return [describeSessions(noted)]
    if (noted.type === 'lease.expired' && noted.attemptId === event.attemptId) return [describeLeaseExpired(noted)]
    if (noted.type === 'resource.acquired' && noted.attemptId === event.attemptId) return waitNotes(describeResources(noted), noted)
    return noted.type === 'lock.acquired' && noted.attemptId === event.attemptId ? waitNotes(describeLocks(noted), noted) : []
  })
  const notes = [...borrowed, ...states].map((note) => `      ${style.dim(note)}\n`)
  // A test that used raw Playwright access says so under its line, whatever its status, with what it lost.
  const raw = rawLine(event.rawAccess, style)
  // A rule's warning is named by its first line: the rest, which can hold page text, waits for the last redaction (R1).
  return `    ${mark} ${name}${setup}${repeat}${variant}  ${style.dim(after)}${warnedWord}${unsteady}\n${notes.join('')}${warningsUnder(ruleWarning && { ...ruleWarning, message: messageLines(ruleWarning.message)[0] ?? '' }, advisory, style)}${raw}${unguardedLines(test, event.attemptId, style)}${evidenceLines(event.evidenceStatus, style)}`
}

// What a test that used raw access lost, in one line under it, marked as its pass is: no rule's warning.
function rawLine(record: RawAccessRecord | undefined, style: Style): string {
  return record === undefined ? '' : `      ${style.yellow(rawPassMark)} ${style.yellow(rawAccessTitle)}  ${style.dim(describeRawAccess(record))}\n`
}

// Each action of the attempt that went unguarded, under its test whatever the test's status: R7's guard on input
// was not in place in the page, as after the page rewrote itself with document.open(), or does not judge the action, as
// a mouse move. So nobody reads the action as one the guard held.
function unguardedLines(test: TestRecord | undefined, attemptId: string, style: Style): string {
  const actions = (test?.events ?? []).filter((noted): noted is ActionEvent => (noted.type === 'action.completed' || noted.type === 'action.failed') && noted.attemptId === attemptId && noted.unguarded === true)
  return actions.map((action) => `      ${style.yellow('!')} ${style.yellow(`${describeActionCall(action)} ${unguardedNote(action)}`)}${action.location === undefined ? '' : `  ${style.dim(formatLine(action.location))}`}\n`).join('')
}

// A test's warnings, in one place under it: its rule's, one line each with the rule first in bold, then each advisory AI
// check that did not pass, marked as such a warning always was.
function warningsUnder(rule: TestWarning | undefined, advisory: readonly string[], style: Style): string {
  const ruleLines = rule === undefined ? [] : messageLines(rule.message).map((line, index) => `      ${index === 0 ? style.bold(style.yellow(line)) : style.yellow(line)}\n`)
  return [...ruleLines, ...advisory.map((warning) => `      ${style.yellow('!')} ${warning}\n`)].join('')
}

// Each target whose driver does not enforce every part of R7 and R8, once, with those parts, so a run that passed says
// which rules its tests were not held to there.
function notEnforcedBlock(result: RunResult, style: Style): string {
  return unenforcedTargets(result).map(({ target, parts }) => `\n  ${style.yellow('!')} Not enforced on ${target}\n${parts.map((part) => `        ${describeNotEnforced(part)}\n`).join('')}`).join('')
}

// Every test that passed with a warning, again in one block at the end, each with its warnings, so nobody takes them for
// clean passes. The block says which of them Retest does not accept as proof: those with a rule's warning.
function warningBlock(result: RunResult, targets: RunTargets, style: Style): string {
  const tests = result.files.flatMap((file) => file.tests).filter(isWarned)
  if (tests.length === 0) return ''
  const listed = tests.map((test) => {
    const label = variantLabel(test.variant, targets)
    const variant = label === undefined ? '' : `  ${style.cyan(label)}`
    const advisory = (test.evaluations ?? []).flatMap((record) => (record.warning === undefined ? [] : [record.warning]))
    return `    ${style.yellow('!')} ${testTitle(test.file, test.name, test.describePath)}${variant}  ${style.dim(formatLine(test.location))}\n${warningsUnder(test.warning, advisory, style)}${rawLine(test.rawAccess, style)}`
  })
  const count = tests.length === 1 ? '1 test passed with a warning.' : `${tests.length} tests passed with a warning.`
  const note = proofNote({ ruleWarned: countRuleWarned(tests), warned: tests.length })
  return `\n  ${style.bold(style.yellow('Warnings'))}  ${style.yellow(note === undefined ? count : `${count} ${note}`)}\n${listed.join('')}`
}

// Every test that passed with raw access and no warning, again at the end beside the warned ones, under a
// heading of its own, each with what it lost. It is no rule's warning, and says nothing of proof.
function rawPassBlock(result: RunResult, targets: RunTargets, style: Style): string {
  const tests = result.files.flatMap((file) => file.tests).filter(passedWithRawAccess)
  if (tests.length === 0) return ''
  const listed = tests.map((test) => {
    const label = variantLabel(test.variant, targets)
    const variant = label === undefined ? '' : `  ${style.cyan(label)}`
    const lost = test.rawAccess === undefined ? '' : `      ${style.dim(describeRawAccess(test.rawAccess))}\n`
    return `    ${style.yellow(rawPassMark)} ${testTitle(test.file, test.name, test.describePath)}${variant}  ${style.dim(formatLine(test.location))}\n${lost}`
  })
  return `\n  ${style.bold(style.yellow('Raw access'))}  ${style.yellow(rawPassedSentence(tests.length))}\n${listed.join('')}`
}

// Evidence that is not complete is said under its test, apart from the test's mark, with each thing it lacks; complete
// evidence, or none asked for, adds nothing.
function evidenceLines(status: EvidenceStatus | undefined, style: Style): string {
  if (status === undefined || status.state === 'complete' || status.state === 'not_requested') return ''
  return `      ${style.yellow('!')} ${style.dim(`evidence ${status.state}`)}\n${gapLines(status.gaps ?? [], style)}`
}

function gapLines(gaps: readonly EvidenceGap[], style: Style): string {
  return gaps.map(gap => `        ${style.dim(`${gap.app === undefined ? '' : `${gap.app}: `}${gap.message}`)}\n`).join('')
}

// What an attempt took and, when it had to wait, who held it as it asked: a line of its own under the first.
function waitNotes(line: string, event: { waitedMs: number; heldBy?: readonly string[] | undefined; heldElsewhere?: number | undefined }): string[] {
  const holders = event.waitedMs === 0 ? undefined : describeHolders(event)
  return holders === undefined ? [line] : [line, holders]
}

function notRunLines(result: RunResult, targets: RunTargets, style: Style): string {
  const tests = testsNotRun(result)
  if (tests.length === 0) return ''
  const lines = tests.map((test) => {
    const reason = notRunReason(result, test)
    const label = variantLabel(test.variant, targets)
    const variant = label === undefined ? '' : `  ${style.cyan(label)}`
    return `    ${testTitle(test.file, test.name, test.describePath)}${variant}${reason === undefined ? '' : `  ${style.dim(messageLines(reason.message).join('\n'))}`}`
  })
  return `\n  ${style.bold('Not run')}\n${lines.join('\n')}\n`
}

function runFailureLines(result: RunResult, style: Style): string {
  const failure = runFailureToShow(result)
  if (failure === undefined) return ''
  const details = Object.entries(failure.details ?? {}).filter(([key, value]) => !saysAgain(failure, key, value)).map(([key, value]) => `${key}  ${formatDetail(value)}`)
  // A strict run's failure for its warned tests says its first line: the Warnings block below names each test.
  const said = messageLines(failure.message).slice(0, failure.details?.['warned'] === undefined ? undefined : 1)
  const lines = [style.red(failureLabel(failure)), ...said, ...details]
  return `\n  ${style.bold('Run failed')}\n${lines.map((line) => `    ${line}`).join('\n')}\n`
}

/** How many of the run's checks passed and failed, as the events of its tests said. */
type CheckCounts = { passed: number; failed: number }

type SummaryContext = { checks: CheckCounts; targets: RunTargets; runFolder: string; style: Style; flags: BaselineFlags | undefined }

function summaryLines(result: RunResult, context: SummaryContext): string {
  const { style } = context
  const summaries = targetSummaries(result, context.targets)
  const rows = testsRows(result, acrossTargets(summaries.length))
  const checks = countChecks(context.checks)
  if (checks.length > 0) rows.push(['Checks', checks.join(' · ')])
  if (result.neverMatchedChecks !== undefined) rows.push(['No match', describeNeverMatched(result.neverMatchedChecks)])
  const hostChecks = countHostChecks(result.files.flatMap((file) => file.tests))
  if (hostChecks.length > 0) rows.push(['Host checks', hostChecks.join(' · ')])
  const evaluations = countEvaluations(result.files.flatMap((file) => file.tests))
  if (evaluations.length > 0) rows.push(['AI checks', evaluations.join(' · ')])
  const diagnostics = diagnosticsTotals(result.files.flatMap((file) => file.tests))
  if (diagnostics !== undefined) rows.push(['Diagnostics', [...diagnostics, diagnosticsLocation(context.runFolder)].join(' · ')])
  const files = fileProblemCounts(result)
  if (files.length > 0) rows.push(['Files', files.join(' · ')])
  if (result.evidenceStatus !== undefined) rows.push(['Evidence', describeEvidence(result.evidenceStatus)])
  if (result.baselinesWritten !== undefined) rows.push(['Baselines', describeBaselinesWritten(result.baselinesWritten, context.flags)])
  if (result.shard !== undefined) rows.push(['Share', `${result.shard.current}/${result.shard.total}`])
  rows.push(['Time', formatDuration(result.durationMs)], ['Output', context.runFolder])
  const notes = runNotes(result)
  const exit = `${result.exitCode}${notes.length === 0 ? '' : ` · ${notes.join(', ')}`}`
  rows.push(['Exit', result.exitCode === 0 ? style.green(exit) : style.red(exit)])
  const width = Math.max(8, ...rows.map(([label]) => label.length + 2))
  const lines = rows.map(([label, value]) => `  ${label.padEnd(width)}${value}`)
  const perTarget = summaries.length > 1 ? `\n${targetLines(summaries, style).join('\n')}\n` : ''
  return `${perTarget}\n${lines.join('\n')}\n\n`
}

// The run's evidence on one line: its state, how many attempts ended each way, and whether the run required it.
function describeEvidence(status: RunEvidenceStatus): string {
  const { complete, partial, unavailable, notRequested } = status.attempts
  const counts = [[complete, 'complete'], [partial, 'partial'], [unavailable, 'unavailable'], [notRequested, 'not recorded']] as const
  const parts = counts.flatMap(([count, label]) => (count === 0 ? [] : [`${count} ${label}`]))
  const state = status.state === 'not_requested' ? 'nothing recorded' : status.state
  // A run whose attempts all ended in its own state says that state once, with their count.
  const shown = parts.length === 1 && parts[0]?.endsWith(` ${state}`) === true ? parts : [state, ...parts]
  return [...shown, ...(status.required === true ? ['required'] : [])].join(' · ')
}

// One line per target, as the columns of a table: the variant, its browser, how its tests ended and their time.
function targetLines(summaries: readonly TargetSummary[], style: Style): string[] {
  const rows = summaries.map((summary) => ({
    label: summary.label,
    browser: summary.browser,
    outcome: `${targetMark(summary, style)} ${countParts(summary.counts, { warned: summary.warned, raw: summary.raw }).join(' · ')}`,
    time: formatDuration(summary.durationMs),
  }))
  const width = (pick: (row: (typeof rows)[number]) => string): number => Math.max(...rows.map((row) => visibleLength(pick(row))))
  const labelWidth = width((row) => row.label)
  const browserWidth = width((row) => row.browser)
  const outcomeWidth = width((row) => row.outcome)
  return rows.map((row) =>
    [
      `  ${style.cyan(row.label.padEnd(labelWidth))}`,
      ...(browserWidth === 0 ? [] : [style.dim(row.browser.padEnd(browserWidth))]),
      `${row.outcome}${' '.repeat(outcomeWidth - visibleLength(row.outcome))}`,
      style.dim(row.time),
    ].join('  '),
  )
}

function targetMark(summary: TargetSummary, style: Style): string {
  const { counts } = summary
  if (counts.failed > 0) return style.red(style.marks.failed)
  if (counts.error > 0 || counts.notRun > 0) return style.yellow('!')
  if (counts.inconclusive > 0) return style.yellow('?')
  if ((counts.unsteady ?? 0) > 0) return style.yellow('~')
  if (summary.warned > 0) return style.yellow('!')
  if (summary.raw > 0) return style.yellow(rawPassMark)
  return style.green(style.marks.passed)
}

function countChecks({ passed, failed }: CheckCounts): string[] {
  return [...(failed > 0 ? [`${failed} failed`] : []), ...(passed > 0 ? [`${passed} passed`] : [])]
}
