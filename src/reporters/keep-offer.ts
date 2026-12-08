import type { RunResult, TestResult } from '../protocol/result.ts'
import type { Variant } from '../protocol/variant.ts'
import type { EventOfType, RunRecord } from './run-record.ts'
import type { RunTargets } from './targets.ts'
import { variantKey } from '../protocol/variant.ts'
import { canRerun } from './commands.ts'
import { traceSubject } from './trace.ts'

/**
 * What a run that kept no screen offers to run again with its screen kept: the first test that did not pass, by its file,
 * the line its `test(` starts on and its `test.for` row, the targets that pick out its variant, and how many tests did not
 * pass.
 */
export type KeepOffer = {
  readonly file: string
  readonly line: number
  readonly row?: number
  readonly targets?: Variant
  readonly failed: number
}

/**
 * The test a run that kept no screen can run again with `--keep` and keep the screen of, or undefined when it cannot.
 * It is the first test that did not pass, as the report's other next steps name it. A run keeps a screen only for a run
 * from a config file that the command line can repeat with `--config`, `--target` and `--strict` alone. It keeps one only
 * for a test that made a call to its page and asked for no raw Playwright access, and only of a browser that is not an
 * Electron app: the screen of the app its first failure was on, or of its first app.
 *
 * @example keepOffer(result, record, runTargets(record, result)) // { file: 'tests/checkout.retest.ts', line: 3, failed: 1 }
 */
export function keepOffer(result: RunResult, record: RunRecord, targets: RunTargets): KeepOffer | undefined {
  const run = record.started
  if (run === undefined || !keptAlike(run)) return undefined
  const failed = result.files.flatMap((file) => file.tests).filter(traceSubject)
  const [test] = failed
  if (test === undefined || test.rawAccess !== undefined) return undefined
  const calls = attemptCalls(record, test)
  if (calls.length === 0 || !keptOnBrowser(test, calls, record, targets)) return undefined
  const row = record.test(test.testId, test.variantKey, test.repeat)?.row
  const named = namedTargets(test, record)
  return { file: test.file, line: test.location.line, ...(row === undefined ? {} : { row }), ...(named === undefined ? {} : { targets: named }), failed: failed.length }
}

/**
 * What the next step under a run that kept no screen says the keep does, for the first of `failed` tests.
 *
 * @example keepWords(1) // 'keeps the failing screen open, to look at and try a line on'
 */
export function keepWords(failed: number): string {
  return failed > 1 ? `keeps the first of ${failed} failing screens open, to look at and try a line on` : 'keeps the failing screen open, to look at and try a line on'
}

// A run `--keep` repeats: from a config file, with no base URL, budget or Playwright test file the command line gave,
// since `--keep` takes none of them, and nothing a program gave that no flag gives.
function keptAlike(run: EventOfType<'run.started'>): boolean {
  const { config, baseUrls, commandLineTimeouts, playwright } = run.options
  if (config === undefined || !canRerun(run) || playwright === true) return false
  return Object.keys(baseUrls ?? {}).length === 0 && Object.keys(commandLineTimeouts ?? {}).length === 0
}

type Call = EventOfType<'action.completed'> | EventOfType<'action.failed'> | EventOfType<'assertion.passed'> | EventOfType<'assertion.failed'>

// The calls the test's last attempt made to its pages. A test that made none failed before its body reached a page, as
// when a page did not open or Retest refused it before it started, and keeps nothing worth a look.
function attemptCalls(record: RunRecord, test: TestResult): Call[] {
  const events = record.test(test.testId, test.variantKey, test.repeat)?.events ?? []
  return events.filter((event): event is Call => (event.type === 'action.completed' || event.type === 'action.failed' || event.type === 'assertion.passed' || event.type === 'assertion.failed') && event.attemptId === test.attemptId)
}

// The run keeps the page of the app the attempt first failed on, or of its first app, and only a browser's. A failure on
// a popup is kept on the app that opened it, which the record does not name, so then every app must be a browser.
function keptOnBrowser(test: TestResult, calls: readonly Call[], record: RunRecord, targets: RunTargets): boolean {
  const variant = test.variant ?? {}
  const apps = testApps(test, record)
  const failedOn = calls.find((call) => (call.type === 'action.failed' || call.type === 'assertion.failed') && call.session !== undefined)?.session
  const kept = failedOn === undefined ? apps.slice(0, 1) : apps.includes(failedOn) ? [failedOn] : apps
  return kept.length > 0 && kept.every((app) => isBrowser(app, variant[app], targets))
}

function isBrowser(app: string, target: string | undefined, targets: RunTargets): boolean {
  if (target === undefined) return false
  const key = variantKey({ [app]: target })
  if (targets.natives?.has(key) === true) return false
  const browser = targets.browsers.get(key)
  return browser !== undefined && browser.target?.electron === undefined
}

// The test's apps in the order it declared them, as collection read them, or as its variant names them.
function testApps(test: TestResult, record: RunRecord): string[] {
  return collected(test, record)?.apps ?? Object.keys(test.variant ?? {})
}

// The targets a `--target` must name for the run to pick this variant alone: each app with more than one target among
// the test's variants. With no collection to read them from, every app is named.
function namedTargets(test: TestResult, record: RunRecord): Variant | undefined {
  const variants = collected(test, record)?.variants
  const named = Object.entries(test.variant ?? {}).filter(([app]) => variants === undefined || new Set(variants.map((variant) => variant[app])).size > 1)
  return named.length === 0 ? undefined : Object.fromEntries(named)
}

function collected(test: TestResult, record: RunRecord): { readonly apps?: string[]; readonly variants?: Variant[] } | undefined {
  const collection = record.files.get(test.file)?.collection
  return collection?.type === 'collection.completed' ? collection.tests.find((each) => each.testId === test.testId) : undefined
}
