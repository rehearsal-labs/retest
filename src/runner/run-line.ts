import type { OwnedPage } from '../driver/contract.ts'
import type { EventBody, EventOrigin, RetestEvent } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { ConfiguredApps } from './contract.ts'
import type { HeldLineTools } from './held-page.ts'
import type { MatchedLocators } from './matched-locators.ts'
import type { BodyReport, InboxAccess, RunningTestOptions } from './running-test.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judgeVariables } from '../evaluation/judges.ts'
import { withEvaluationFailures } from '../evaluation/run-evaluations.ts'
import { elapsedMs, monotonicClock } from '../protocol/deadline.ts'
import { retestEventSchema } from '../protocol/events.ts'
import { errorMessage, failure, withAlso } from '../protocol/failures.ts'
import { testId, testTitle } from '../protocol/run-folder.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { originOf } from '../protocol/url.ts'
import { newAttemptId } from './attempt-id.ts'
import { HeldPage, heldLineTools } from './held-page.ts'
import { AttemptInbox } from './inbox.ts'
import { loadTests } from './load-tests.ts'
import { fileProcessFailure, laterTestsReason } from './process-failures.ts'
import { Redactor } from './redactor.ts'
import { abortGraceMs, RunningTest } from './running-test.ts'
import { SecretFiller, secretVariables } from './secrets.ts'
import { TestFileProcess } from './test-file-process.ts'

/*
 * One line of test code, run on a page that is already open, as a test's body would run it.
 *
 *   const answer = await runLine(held, "await page.getByRole('button', { name: 'Pay now' }).click()")
 *   const answer = await runLine(held, "await expect(page.getByText('Order #')).toBeVisible()")
 *
 * `runLine(on, line, options?)` takes a `HeldPage` from a run that kept its page, or a `LinePage`: any page the caller
 * owns through the driver contract, such as an agent session's. The line runs in a test file's process of its own, a
 * new one for each call, as the body of a test that has the page under its app's name and as `page`, with `expect`,
 * `secret`, `inbox` and `test` as a test file imports them. It is ordinary test code: its commands go to the page over
 * the channel a test's do, an action waits as a test's waits, the runner judges every look itself, a secret is typed by
 * name only and never reaches the line's process, and nothing forces a click. The process gets the environment a test
 * file's process gets in the run the page came from, never the runner's own: the variables secrets and judges read from
 * are left out.
 *
 * - Every rule of a test holds, but one: a line that made no check carries no warning for it (R2), since one line that
 *   only clicks is not a test. A check that passed on a locator that matched nothing is still named in the answer. A
 *   line that forgets its `await`, or sends two commands to the page at once, fails as a test does.
 * - A line sees no variable of an earlier line. Each call is its own body.
 * - One line at a time on a page: a second call while one runs on the same page is refused with `concurrent_commands`,
 *   and nothing reaches the page.
 * - A line that never returns is stopped at the test's time limit, as a test is, and its process ended. A command it
 *   left with the page is stopped there; the page stays usable as far as its browser allows.
 * - `options.signal` stops a line, and so does releasing the held page it runs on.
 * - Not in a line: AI checks (`test.evaluate`), screenshot comparisons, files and downloads, and waiting for a popup.
 *   Each is refused by name, as in a run that has none.
 *
 * The answer says whether the line passed, and the failure as a test would get it; the steps it made, its actions and
 * checks, as the events a test writes for them; the looks its checks rested on; every event, stamped and redacted as a
 * run's are; and what the line printed.
 */

/**
 * A page the caller owns, for a line: the page, the name a line knows it by besides `page`, whether it emulates a touch
 * screen, the budgets a line runs within, and the config whose secrets and inboxes a line may use, as `ConfiguredApps`
 * gives them to a run, and whose test id attribute its getByTestId reads. `openedAt` is when the session began: an inbox read takes only mail that came after it. The
 * line's process starts with `environment`, or this process's own, without the variables the config's secrets and
 * judges read from. `redactor` is the session's own, which every value a line reads (a secret a function gives, an
 * inbox code, a link with a token) is taught to and every word of every line is hidden by, so a value one line learned
 * stays hidden from the next line and from the session's looks (R1); a line given none gets one of its own. `matched`
 * is the session's own record of the locators its lines found an element for, which each line adds to, so a check is
 * judged against every line of the session as a test's check is judged against the whole test; a line given none
 * judges its checks against itself alone.
 */
export type LinePage = {
  readonly page: OwnedPage
  readonly app?: string
  readonly touch?: boolean
  readonly timeouts: Timeouts
  readonly apps?: ConfiguredApps
  readonly openedAt?: Date
  readonly environment?: Readonly<Record<string, string>>
  readonly redactor?: Redactor
  readonly matched?: MatchedLocators
}

export type LineOptions = {
  /** Stops the line, as a stopped run stops a test. */
  readonly signal?: AbortSignal
}

/** An action or a check a line made, as the event a test writes for it. */
export type LineStep = Extract<RetestEvent, { type: 'action.completed' | 'action.failed' | 'assertion.passed' | 'assertion.failed' }>

/** A look at a locator's elements that a check of the line rested on. */
export type LineLook = Extract<RetestEvent, { type: 'observation' }>

/** What one line came to. */
export type LineAnswer = {
  readonly status: 'passed' | 'failed'
  /** The failure as a test would get it, redacted. Absent when the line passed. */
  readonly failure?: Failure
  /** Each action and check, in order. */
  readonly steps: readonly LineStep[]
  /** Each look a check served, in order: the one an assertion names by its `observationId`. */
  readonly looks: readonly LineLook[]
  /** Every event the line wrote, navigations and routes included, stamped with a run id of the line's own. */
  readonly events: readonly RetestEvent[]
  /** What the line printed, both streams in the order they came, redacted. */
  readonly output: string
  readonly durationMs: number
  /**
   * Each locator a check of the line passed on while it matched nothing, as the record writes it, once. Nothing matched
   * it in this line, nor in any earlier line that shared the page's `matched`. Absent when there is none.
   */
  readonly neverMatched?: readonly string[]
}

/** What a line needs, from a held page or a page the caller owns. */
type LineSetup = {
  readonly page: OwnedPage
  readonly app: string
  readonly touch: boolean
  readonly timeouts: Timeouts
  readonly redactor: Redactor
  readonly fillSecret?: NonNullable<RunningTestOptions['fillSecret']>
  readonly requestSecret?: NonNullable<RunningTestOptions['requestSecret']>
  readonly inbox?: InboxAccess
  readonly hiddenVariables: readonly string[]
  readonly environment?: Readonly<Record<string, string>>
  readonly onRelease?: HeldLineTools['onRelease']
  /** The attribute the line's getByTestId reads, when the config names one other than data-testid (C-004). */
  readonly testIdAttribute?: string
  /** Why no line may run on the page now, when something says so. */
  readonly refusal?: Failure
  /** What the session's earlier lines found on its pages, which this line adds to. */
  readonly matched?: MatchedLocators
}

const lineFile = 'line.retest.ts'
const lineTestName = 'line'

// The pages a line is running on now.
const busy = new WeakSet<OwnedPage>()

// Names a line may not bind its page under: the words JavaScript reserves, the two strict code cannot bind, and the
// names the line file imports.
const unbindable: ReadonlySet<string> = new Set([
  ...'await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield'.split(' '),
  'arguments', 'eval', 'expect', 'inbox', 'secret', 'test', 'page',
])

/**
 * Runs one line of test code on a page, as the body of a test, and answers with what it came to. Never throws for the
 * line's own problems; a line that cannot run says why in its answer.
 *
 * @example const answer = await runLine(held, "await page.getByRole('button', { name: 'Pay now' }).click()")
 */
export async function runLine(on: HeldPage | LinePage, line: string, options: LineOptions = {}): Promise<LineAnswer> {
  const startedAt = monotonicClock()
  const setup = on instanceof HeldPage ? heldSetup(on) : ownedSetup(on)
  const refused = (problem: Failure): LineAnswer => ({ status: 'failed', failure: setup.redactor.redactFailure(problem), steps: [], looks: [], events: [], output: '', durationMs: elapsedMs(startedAt) })
  if (setup.refusal !== undefined) return refused(setup.refusal)
  if (typeof line !== 'string' || line.trim() === '') return refused(failure('usage', 'runLine takes one line of test code, such as await page.getByRole(\'button\').click().'))
  if (options.signal?.aborted === true) return refused(failure('interrupted', 'The line was stopped before it started.'))
  if (busy.has(setup.page)) return refused({ ...failure('concurrent_commands', `Another line is still running on ${setup.app}. Retest runs one line at a time on a page; wait for it to finish.`), details: { refused: 'concurrent' } })
  busy.add(setup.page)
  const folder = mkdtempSync(join(tmpdir(), 'retest-line-'))
  try {
    writeFileSync(join(folder, lineFile), lineSource(line, setup.app))
    return await runInProcess(setup, folder, startedAt, options.signal)
  } catch (error) {
    return refused(failure('test_error', `Retest could not run the line: ${errorMessage(error)}`))
  } finally {
    busy.delete(setup.page)
    rmSync(folder, { recursive: true, force: true })
  }
}

// The line as the body of the one test of a file of its own: the page as `page`, and under its app's name when that is
// a name code can bind. The line has a line of its own, so a statement it starts on the line ends there.
function lineSource(line: string, app: string): string {
  const alias = /^[A-Za-z_$][\w$]*$/.test(app) && !unbindable.has(app) ? [`  const ${app} = page`] : []
  return [`import { expect, inbox, secret, test } from ${JSON.stringify(ownPackageName())}`, '', `test(${JSON.stringify(lineTestName)}, async ({ page }) => {`, ...alias, line, '})', ''].join('\n')
}

// The package name test files import Retest by, which the line's process resolves to this copy.
function ownPackageName(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  const name = isPlainObject(manifest) ? manifest['name'] : undefined
  if (typeof name !== 'string') throw new Error('The Retest package.json has no name.')
  return name
}

async function runInProcess(setup: LineSetup, folder: string, startedAt: number, signal: AbortSignal | undefined): Promise<LineAnswer> {
  const { redactor, timeouts } = setup
  const runId = randomUUID()
  const events: RetestEvent[] = []
  const record = (body: EventBody, origin: EventOrigin = 'parent'): void => {
    const stamped: RetestEvent = { schemaVersion: 1, runId, sequence: events.length, time: new Date().toISOString(), elapsedMs: elapsedMs(startedAt), origin, ...body }
    events.push(redactor.redactFields(retestEventSchema, stamped))
  }
  const output: string[] = []
  const streams = { stdout: redactor.stream(), stderr: redactor.stream() }
  const child = TestFileProcess.spawn({
    onOutput: (stream, text) => void output.push(streams[stream].write(text)),
    hiddenVariables: setup.hiddenVariables,
    ...(setup.environment === undefined ? {} : { environment: setup.environment }),
  })
  const answer = (problem: Failure | undefined, report?: BodyReport): LineAnswer => {
    output.push(streams.stdout.end(), streams.stderr.end())
    const steps = events.filter((event): event is LineStep => event.type === 'action.completed' || event.type === 'action.failed' || event.type === 'assertion.passed' || event.type === 'assertion.failed')
    const looks = events.filter((event): event is LineLook => event.type === 'observation')
    const shown = problem === undefined ? {} : { failure: redactor.redactFailure(problem) }
    const unmatched = [...new Set((report?.checks.hollow ?? []).flatMap((check) => (check.neverMatched === undefined ? [] : [check.neverMatched])))]
    return { status: problem === undefined ? 'passed' : 'failed', ...shown, steps, looks, events, output: output.join(''), durationMs: elapsedMs(startedAt), ...(unmatched.length === 0 ? {} : { neverMatched: unmatched }) }
  }
  // The stop and the page's release are heard from the moment the line's process starts: before the line runs, either
  // ends the process and the line answers that it was stopped; once it runs, either stops it as a stopped test stops.
  let stopping: Failure | undefined
  let stop = (problem: Failure): void => {
    stopping ??= problem
    void child.kill()
  }
  const stopped = (): void => stop(failure('interrupted', 'The line was stopped.'))
  signal?.addEventListener('abort', stopped, { once: true })
  const stopHearing = setup.onRelease?.(() => stop(failure('interrupted', 'The held page was released, so the line stopped.')))
  if (signal?.aborted === true) stopped()
  try {
    const loaded = await loadTests(child, { file: lineFile, rootDir: folder, timeoutMs: timeouts.collection })
    if (stopping !== undefined) return answer(stopping)
    if (!loaded.ok) return answer(loaded.failure)
    const attemptId = newAttemptId()
    const running = new RunningTest({
      process: child,
      pages: new Map([[setup.app, setup.page]]),
      testId: testId(lineFile, testTitle(lineTestName)),
      attemptId,
      timeouts,
      emit: record,
      redactor,
      ...(setup.fillSecret === undefined ? {} : { fillSecret: setup.fillSecret }),
      ...(setup.requestSecret === undefined ? {} : { requestSecret: setup.requestSecret }),
      ...(setup.inbox === undefined ? {} : { inbox: setup.inbox }),
      ...(setup.touch ? { touch: new Set([setup.app]) } : {}),
      ...(setup.testIdAttribute === undefined ? {} : { testIdAttribute: setup.testIdAttribute }),
      ...(setup.matched === undefined ? {} : { matched: setup.matched }),
    })
    stop = (problem: Failure): void => running.revoke(problem, abortGraceMs)
    let report: BodyReport
    try {
      report = await running.run()
      await running.settle(timeouts.cleanup)
    } finally {
      running.close()
    }
    const closed = await child.close(abortGraceMs)
    const ended = fileProcessFailure({ file: lineFile, closed, errors: child.errors, killed: child.killed, exitRecorded: laterTestsReason(lineTestName, report) !== undefined })
    const verdict = withEvaluationFailures({ reported: report.failure, recorded: [], observed: [...(report.observed ?? []), ...running.sentAfterReport] })
    if (verdict === undefined) return answer(ended, report)
    return answer(ended === undefined ? verdict : withAlso(verdict, [ended]), report)
  } finally {
    signal?.removeEventListener('abort', stopped)
    stopHearing?.()
    await child.kill()
  }
}

// A held page's line runs as its test's body ran: its budgets, its secrets, its inboxes, its redactor, the environment
// its process had and the attribute its test ids were read from.
function heldSetup(held: HeldPage): LineSetup {
  const tools = heldLineTools(held)
  const base = { page: held.page, app: held.app, timeouts: held.timeouts, redactor: held.redactor }
  if (tools === undefined) return { ...base, touch: false, hiddenVariables: [], refusal: failure('usage', 'This page was never held by a run, so Retest cannot run a line on it.') }
  const refusal = held.released
    ? failure('usage', `The page of ${held.app} was released, so no line can run on it.`)
    : held.lost !== undefined
      ? failure('session_lost', `The browser of ${held.app} was lost while its page was held: ${held.lost}`)
      : undefined
  return {
    ...base,
    touch: tools.touch,
    hiddenVariables: tools.hiddenVariables,
    ...(tools.environment === undefined ? {} : { environment: tools.environment }),
    ...(tools.fillSecret === undefined ? {} : { fillSecret: tools.fillSecret }),
    ...(tools.requestSecret === undefined ? {} : { requestSecret: tools.requestSecret }),
    ...(tools.inbox === undefined ? {} : { inbox: tools.inbox }),
    ...(tools.testIdAttribute === undefined ? {} : { testIdAttribute: tools.testIdAttribute }),
    onRelease: tools.onRelease,
    ...(refusal === undefined ? {} : { refusal }),
  }
}

// A page the caller owns types the config's secrets on the origins of its app's base address and those each secret
// lists, reads the config's inboxes from when the session began, and reads a test id from the config's attribute; with
// no config, it types and reads nothing, and a test id is data-testid.
function ownedSetup(on: LinePage): LineSetup {
  const redactor = on.redactor ?? new Redactor()
  const app = on.app ?? 'page'
  const attribute = on.apps?.config.testIdAttribute
  const base = { page: on.page, app, touch: on.touch === true, timeouts: on.timeouts, redactor, ...(on.environment === undefined ? {} : { environment: on.environment }), ...(attribute === undefined ? {} : { testIdAttribute: attribute }), ...(on.matched === undefined ? {} : { matched: on.matched }) }
  const { apps } = on
  if (apps === undefined) return { ...base, hiddenVariables: [] }
  const { config } = apps
  const filler = new SecretFiller(apps.secrets, config.secrets, redactor)
  const origin = originOf(apps.baseUrls?.[app] ?? config.apps.get(app)?.baseUrl)
  const origins = origin === undefined ? [] : [origin]
  const fillSecret: NonNullable<RunningTestOptions['fillSecret']> = (command, context) => filler.resolve(command, { ...context, appOrigins: origins })
  const hiddenVariables = [...secretVariables(config.secrets), ...judgeVariables(config.evaluation)]
  const inboxes = config.inboxes
  if (inboxes === undefined) return { ...base, hiddenVariables, fillSecret }
  const attempt = new AttemptInbox({ inboxes, redactor, startedAt: on.openedAt?.getTime() ?? Date.now() })
  const inbox: InboxAccess = {
    read: (request, budget) => attempt.read(request, budget),
    fillCode: (command, context) => attempt.resolveCode(command, { ...context, appOrigins: origins }),
    openLink: (reference) => attempt.resolveLink(reference, { appOrigins: origins }),
  }
  return { ...base, hiddenVariables, fillSecret, inbox }
}
