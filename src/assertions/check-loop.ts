import type { RunTime } from '../api/run-time.ts'
import type { CommandResult, Observation, ObserveAfter, PageCommand } from '../protocol/commands.ts'
import type { ChildEvent } from '../protocol/events.ts'
import type { Failure, SourceLocation, TruncatedText } from '../protocol/failures.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { LayoutCheckRecord, LayoutRecord } from '../protocol/layout-checks.ts'
import type { CheckRecord, LocatorCheckRecord, PageCheckRecord, PageLook } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { ScreenshotCheckRecord, ScreenshotLook } from '../protocol/screenshot.ts'
import type { Look } from './look-until.ts'
import { recordedLimit } from '../protocol/aria-snapshot.ts'
import { describeMatches } from '../protocol/commands.ts'
import { elapsedMs } from '../protocol/deadline.ts'
import { failure, truncateText, withLocation } from '../protocol/failures.ts'
import { layoutCheck, layoutRequest } from '../protocol/layout-checks.ts'
import { isLayoutCheck, isPageCheck, isScreenshotCheck, locatorCheck, lookFactsFor } from '../protocol/locator-checks.ts'
import { describeEmptyStep, describeLocator } from '../protocol/locator.ts'
import { baselineHoldMs, pictureWaits, screenshotCheck, screenshotRequest } from '../protocol/screenshot.ts'
import { lookUntil } from './look-until.ts'
import { pageCheckOf, sentDecided } from './sent-check.ts'

/** A look a check sends: at a locator's elements, at the page, a layout measure, or a picture. */
type LookCommand = Extract<PageCommand, { kind: 'observe' | 'observePage' | 'observeLayout' | 'observeScreenshot' }>

/** An assertion as a check writes it, before the runner judges it again on the look it names. */
type CheckAssertion = Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }>

/**
 * One check of an app's page, as the test file's process asks for it: the matcher and its arguments, the element it was
 * called on, absent for a check of the page, its time, its place and step, and whether the test asked for `expect.soft`.
 */
export type CheckRequest = {
  readonly testId: string
  readonly attemptId: string
  readonly stepId?: string | undefined
  readonly app: string
  readonly check: CheckRecord
  readonly locator?: LocatorRecipe | undefined
  readonly timeoutMs: number
  readonly location?: SourceLocation | undefined
  readonly soft: boolean
}

export type CheckOptions = {
  /** Sends one look within `timeoutMs`, and answers with what the page showed, with the id and session it was served with. */
  readonly look: (command: LookCommand, timeoutMs: number) => Promise<CommandResult>
  /** The clock the looks are timed on, and the waits between them. */
  readonly time: RunTime
}

/**
 * How a check ended: its assertion, and its failure when it did not pass. `soft` marks a failure that is the check's own
 * verdict in a test that asked for `expect.soft`, which goes on after it; a page that could not be read stops the test as
 * usual, soft or not.
 */
export type CheckOutcome = { readonly assertion: CheckAssertion; readonly failure: Failure | undefined; readonly soft: boolean }

/** What an assertion says of its check, apart from how the looks went. */
type Described = { matcher: string; expected: TruncatedText; actual: TruncatedText | null; locator?: LocatorRecipe; comparison?: string; layout?: LayoutRecord }

/** How many looks a check took, in how long. */
type Looked = { attempts: number; timeoutMs: number }

/**
 * How one kind of check looks and decides: the look it sends, what it reads from the answer, when it may stop looking,
 * whether what it saw passes, what its assertion says, and why it failed. `ambiguous` says a look found several
 * elements where the check needs one, which no later look is waited for, or an element the check is not made on
 * at all. `delays` spaces its looks, as a picture's are.
 */
type Plan<Observed> = {
  command(after: ObserveAfter | undefined, previous: string | undefined): LookCommand
  read(result: Extract<CommandResult, { ok: true }>): Observed | undefined
  settled(observed: Observed): boolean
  ambiguous(observed: Observed): boolean
  passes(observed: Observed): boolean
  described(last: Observed | undefined): Described
  unmet(last: Observed | undefined, looked: Looked): Failure
  delays?: readonly number[]
}

/**
 * Looks at an app's page until the check passes or its time runs out, then decides. A check that needs exactly one
 * element and finds several fails `ambiguous` at once, as Playwright's do: it is not looked at again. It only ever
 * reads the page: it never repeats the action before it, so a check made just after an action waits for the app's
 * answer to it. The
 * assertion names the look its verdict rested on, its last, by the id and the session that look was served with, and
 * carries the check whole, so the runner can judge that look again.
 *
 * @example const { assertion, failure } = await runCheck(request, { look, time: hostTime })
 */
export async function runCheck(request: CheckRequest, options: CheckOptions): Promise<CheckOutcome> {
  const { check, locator } = request
  if (isScreenshotCheck(check)) return runPlan(screenshotPlan(check, locator), request, options)
  if (isLayoutCheck(check)) return runPlan(layoutPlan(check, locator), request, options)
  if (isPageCheck(check)) return runPlan(pagePlan(check), request, options)
  if (locator === undefined) throw new Error(`A ${check.matcher} check reached the check loop without its locator; checkShapeProblem refuses such a request first.`)
  return runPlan(locatorPlan(check, locator, options.time), request, options)
}

/**
 * Why a check cannot be made as asked, or nothing when it can: a check of an element needs the element, and a check of
 * the page takes none. A screenshot is of the page or of one element.
 *
 * @example checkShapeProblem({ matcher: 'toBeVisible' }, undefined) // 'a toBeVisible check without the element it checks'
 */
export function checkShapeProblem(check: CheckRecord, locator: LocatorRecipe | undefined): string | undefined {
  if (isScreenshotCheck(check)) return undefined
  if (isPageCheck(check) || (isLayoutCheck(check) && check.matcher === 'toScrollHorizontally')) {
    return locator === undefined ? undefined : `a ${check.matcher} check of the page for ${describeLocator(locator)}`
  }
  return locator === undefined ? `a ${check.matcher} check without the element it checks` : undefined
}

async function runPlan<Observed>(plan: Plan<Observed>, request: CheckRequest, { look, time }: CheckOptions): Promise<CheckOutcome> {
  const { timeoutMs, location } = request
  // A picture must match the one before it to have settled, so each look names the look before it.
  let previous: string | undefined
  const looked = await lookUntil<Observed>({
    time,
    timeoutMs,
    location,
    look: (lookMs, after) => look(plan.command(after, previous), lookMs),
    read: (result) => {
      const observed = plan.read(result)
      if (observed === undefined) return undefined
      if ('observationId' in result) previous = result.observationId
      return lookOf(observed, result)
    },
    passes: (observed) => plan.settled(observed) || plan.ambiguous(observed),
    ...(plan.delays === undefined ? {} : { delays: plan.delays }),
  })
  const { stopped, attempts, unanswered } = looked
  const last = looked.last?.observation
  const passed = stopped === undefined && last !== undefined && plan.passes(last)
  const fields = {
    testId: request.testId,
    attemptId: request.attemptId,
    ...(request.stepId === undefined ? {} : { stepId: request.stepId }),
    session: request.app,
    ...plan.described(last),
    attempts,
    ...(unanswered > 0 ? { unanswered } : {}),
    timeoutMs,
    durationMs: elapsedMs(looked.startedAt, time.now),
    ...(location === undefined ? {} : { location }),
    ...lookReference(looked.last),
    check: request.check,
  }
  if (passed) return { assertion: { type: 'assertion.passed', ...fields }, failure: undefined, soft: false }
  // Only the check's own verdict is softened; a page that could not be read stops the test as usual.
  if (stopped !== undefined) return { assertion: { type: 'assertion.failed', ...fields, failure: stopped }, failure: stopped, soft: false }
  const unmet = withLocation(plan.unmet(last, { attempts, timeoutMs }), location)
  return { assertion: { type: 'assertion.failed', ...fields, ...(request.soft ? { soft: true as const } : {}), failure: unmet }, failure: unmet, soft: request.soft }
}

function locatorPlan(record: LocatorCheckRecord, recipe: LocatorRecipe, time: RunTime): Plan<Observation> {
  const check = locatorCheck(record)
  const limit = recordedLimit(record.matcher)
  // The one element a check is not made on at all, as an element that is not an image for toBeLoaded, by name.
  const refusedOn = (observation: Observation): string | undefined => (observation.count === 1 ? check.refused?.(observation, describeLocator(recipe)) : undefined)
  // A check that needs a fact every look does not read asks its looks for it.
  const facts = lookFactsFor(record)
  const steady = record.matcher === 'toMatchAriaSnapshot' && !('text' in record) ? steadyTree(check.passes, time) : undefined
  return {
    command: (after) => ({ kind: 'observe', locator: recipe, ...(after === undefined ? {} : { after }), check: true, ...(facts === undefined ? {} : { facts }) }),
    read: (result) => (result.kind === 'observe' ? result.observation : undefined),
    settled: steady === undefined ? check.passes : steady.settled,
    ambiguous: (observation) => (check.single && observation.count > 1) || refusedOn(observation) !== undefined,
    passes: steady === undefined ? check.passes : (observation) => check.passes(observation) && steady.isSteady(),
    described: (last) => ({
      matcher: check.matcher,
      locator: recipe,
      expected: truncateText(check.expected, limit),
      actual: last === undefined ? null : nullableText(check.actual(last), limit),
      ...(check.comparison === undefined ? {} : { comparison: check.comparison }),
    }),
    unmet: (last, { attempts, timeoutMs }) => {
      const named = describeLocator(recipe)
      const looked = lookedFor(attempts, timeoutMs)
      const details = {
        expected: truncateText(check.expected, limit),
        received: last === undefined ? null : nullableText(check.actual(last), limit),
        attempts,
        timeoutMs,
        ...(check.comparison === undefined ? {} : { comparison: check.comparison }),
      }
      if (last === undefined || (check.single && last.count === 0)) {
        const step = last?.emptyStep === undefined ? undefined : describeEmptyStep(recipe, last.emptyStep)
        return { ...failure('not_found', `${named} matched no element.${step === undefined ? '' : ` ${step}`} ${looked}`), details }
      }
      // Several matches end the check on the look that found them, so how long it looked says nothing.
      if (check.single && last.count > 1) return { ...failure('ambiguous', `${named} matched ${last.count} elements, and ${check.matcher} needs exactly one.${describeMatches(last.items)}`), details }
      const refused = refusedOn(last)
      if (refused !== undefined) return { ...failure('unsupported', refused), details }
      if (steady !== undefined && check.passes(last) && !steady.isSteady()) {
        return { ...failure('check_failed', `The ARIA tree of ${named} kept changing and never settled for ${baselineHoldMs} ms, so no baseline was written. ${looked}`), details }
      }
      return { ...failure('check_failed', `${check.mismatch(last, named)} ${looked}`), details }
    },
  }
}

// A tree a run writes as an ARIA baseline must have read the same for `baselineHoldMs`, so a page that shows a loading
// state for a moment never writes that state. A tree that never holds still fails the check, and no baseline is written.
function steadyTree(passes: (observation: Observation) => boolean, time: RunTime): { settled(observation: Observation): boolean; isSteady(): boolean } {
  let held: { tree: string | undefined; since: number } | undefined
  let isSteady = false
  return {
    settled: (observation) => {
      if (!passes(observation)) {
        held = undefined
        isSteady = false
        return false
      }
      const tree = observation.facts?.aria
      if (held === undefined || held.tree !== tree) {
        held = { tree, since: time.now() }
        isSteady = false
        return false
      }
      isSteady = time.now() - held.since >= baselineHoldMs
      return isSteady
    },
    isSteady: () => isSteady,
  }
}

// A look at the page holds its address and title, and the app's base URL a relative address is read against; for
// toHaveSent, the requests sent too. Its negation judges what was sent without waiting for more, once a request it may
// match by its answer has the answer.
function pagePlan(record: PageCheckRecord): Plan<PageLook> {
  const check = pageCheckOf(record)
  const sent = record.matcher === 'toHaveSent' ? record : undefined
  const decided = (look: PageLook): boolean => sent !== undefined && sentDecided(sent.request, sent.not === true, look)
  return {
    command: (after) => ({ kind: 'observePage', ...(after === undefined ? {} : { after }), check: true, ...(sent === undefined ? {} : { requests: sent.scope ?? 'page' }), ...(sent?.request.headers === undefined ? {} : { allHeaders: true }) }),
    read: (result) => {
      if (result.kind !== 'observePage') return undefined
      return result.baseUrl === undefined ? result.observation : { ...result.observation, baseUrl: result.baseUrl }
    },
    settled: (look) => check.passes(look) && (sent?.not !== true || decided(look)),
    ambiguous: decided,
    passes: check.passes,
    described: (last) => ({ matcher: check.matcher, expected: truncateText(check.expected), actual: last === undefined ? null : nullableText(check.actual(last)), comparison: check.comparison }),
    unmet: (last, { attempts, timeoutMs }) => {
      if (last === undefined) return noLook(timeoutMs)
      const details = { expected: truncateText(check.expected), received: nullableText(check.actual(last)), attempts, timeoutMs, comparison: check.comparison }
      // A check decided by one look did not wait, so it says nothing of looking again.
      const looked = decided(last) ? '' : ` ${lookedFor(attempts, timeoutMs)}`
      const [first, ...lines] = check.mismatch(last).split('\n')
      return { ...failure('check_failed', [`${first}${looked}`, ...lines].join('\n')), details }
    },
  }
}

// A layout look measures what the check needs, and the assertion records what the last one measured.
function layoutPlan(record: LayoutCheckRecord, recipe: LocatorRecipe | undefined): Plan<LayoutLook> {
  const check = layoutCheck(record)
  const request = layoutRequest(record, recipe)
  return {
    command: (after) => ({ kind: 'observeLayout', ...request, ...(after === undefined ? {} : { after }), check: true }),
    read: (result) => (result.kind === 'observeLayout' ? result.observation : undefined),
    settled: check.passes,
    // A check that compares every match takes several, so only a check about one element each ends at once on several.
    ambiguous: (look) => request.every !== true && look.targets.some((target) => target.count > 1),
    passes: check.passes,
    described: (last) => ({
      matcher: check.matcher,
      ...(recipe === undefined ? {} : { locator: recipe }),
      expected: truncateText(check.expected),
      actual: last === undefined ? null : nullableText(check.actual(last)),
      comparison: check.comparison,
      ...(last === undefined ? {} : { layout: check.measured(last) }),
    }),
    unmet: (last, { attempts, timeoutMs }) => {
      if (last === undefined) return noLook(timeoutMs)
      const details = { expected: truncateText(check.expected), received: nullableText(check.actual(last)), attempts, timeoutMs, comparison: check.comparison }
      const reason = check.unmet(last, recipe)
      return { ...failure(reason.class, reason.class === 'ambiguous' ? reason.message : `${reason.message} ${lookedFor(attempts, timeoutMs)}`), details }
    },
  }
}

// Pictures are taken at the waits `pictureWaits` lists, until one has settled against the one before it and passes
// against its baseline, the baseline is missing or cannot be read, or the time runs out; the last is judged.
function screenshotPlan(record: ScreenshotCheckRecord, recipe: LocatorRecipe | undefined): Plan<ScreenshotLook> {
  const check = screenshotCheck(record)
  const request = screenshotRequest(record, recipe)
  return {
    command: (_after, previous) => ({ kind: 'observeScreenshot', ...request, ...(previous === undefined ? {} : { previous }), check: true }),
    read: (result) => (result.kind === 'observeScreenshot' ? result.observation : undefined),
    settled: check.done,
    ambiguous: (look) => (look.target?.count ?? 0) > 1,
    passes: check.passes,
    described: (last) => ({
      matcher: check.matcher,
      ...(recipe === undefined ? {} : { locator: recipe }),
      expected: truncateText(check.expected),
      actual: last === undefined ? null : nullableText(check.actual(last)),
      comparison: check.comparison,
    }),
    unmet: (last, { attempts, timeoutMs }) => {
      if (last === undefined) return noLook(timeoutMs)
      const details = { expected: truncateText(check.expected), received: nullableText(check.actual(last)), attempts, timeoutMs, comparison: check.comparison }
      const reason = check.unmet(last, recipe)
      // A picture or a baseline that cannot be read says all there is, as the runner's own judgement says it, and so do
      // several matches, which end the check on the look that found them.
      const message = reason.class === 'setup_failed' || reason.class === 'ambiguous' ? reason.message : `${reason.message} ${lookedFor(attempts, timeoutMs)}`
      return { ...failure(reason.class, message), details }
    },
    delays: pictureWaits,
  }
}

// A look as the loop keeps it: what it saw, the id and the session it was served with, and the page's change count.
function lookOf<Observed>(observation: Observed, result: Extract<CommandResult, { ok: true }>): Look<Observed> {
  const observationId = 'observationId' in result ? result.observationId : undefined
  const sessionId = 'sessionId' in result ? result.sessionId : undefined
  const changes = 'changes' in result ? result.changes : undefined
  return { observation, observationId, sessionId, changes }
}

// The id and the session of the look an assertion rested on, as its event names them.
function lookReference(look: Look<unknown> | undefined): { observationId?: string; sessionId?: string } {
  const id = look?.observationId
  if (id === undefined) return {}
  const session = look?.sessionId
  return session === undefined ? { observationId: id } : { observationId: id, sessionId: session }
}

function lookedFor(attempts: number, timeoutMs: number): string {
  return `Looked ${attempts} ${attempts === 1 ? 'time' : 'times'} in ${timeoutMs} ms.`
}

function noLook(timeoutMs: number): Failure {
  return failure('timeout', `The page answered no look within ${timeoutMs} ms.`)
}

export function nullableText(text: string | null, limit?: number): TruncatedText | null {
  return text === null ? null : truncateText(text, limit)
}
