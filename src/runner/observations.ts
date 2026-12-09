import type { Observation, PageObservation } from '../protocol/commands.ts'
import type { ChildEvent, EventBody } from '../protocol/events.ts'
import type { Failure, FailureDetail } from '../protocol/failures.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { LayoutCheckRecord, LayoutRequest } from '../protocol/layout-checks.ts'
import type { CheckRecord, LocatorCheckRecord, PageCheckRecord, PageLook } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { ScreenshotCheckRecord, ScreenshotLook, ScreenshotRequest } from '../protocol/screenshot.ts'
import type { Redactor } from './redactor.ts'
import { isDeepStrictEqual } from 'node:util'
import { recordedLimit } from '../protocol/aria-snapshot.ts'
import { describeMatches } from '../protocol/commands.ts'
import { failure, truncateText } from '../protocol/failures.ts'
import { layoutCheck, layoutRequest } from '../protocol/layout-checks.ts'
import { pageCheckOf, sentMatchCount } from '../assertions/sent-check.ts'
import { checkRecordProblem, decidedByLook, isLayoutCheck, isPageCheck, isScreenshotCheck, locatorCheck, mapLocatorCheckText, mapPageCheckText } from '../protocol/locator-checks.ts'
import { describeEmptyStep, describeLocator, locatorRecipeSchema } from '../protocol/locator.ts'
import { formatObservationId } from '../protocol/observation-record.ts'
import { cleanTitle, recordedTitle } from '../protocol/page-facts.ts'
import { screenshotCheck, screenshotRequest } from '../protocol/screenshot.ts'
import { quoteText } from '../protocol/text.ts'

/** A page as an event records it: its origin and path, and its title when it has one. */
export type PageFields = { pageUrl?: string; pageTitle?: string }

/**
 * A look the parent served: the app and locator it read, the session that served it, the observation as sent,
 * redacted and whole, and the page it read, as the look itself read it. A look at the page itself holds what it saw
 * of the page, as sent, and the app's base URL. A layout look holds what it was asked to measure and what it measured.
 */
type ServedObservation =
  | (PageFields & { app: string; sessionId: string; locator: LocatorRecipe; observation: Observation })
  | { app: string; sessionId: string; page: PageLook }
  | (PageFields & { app: string; sessionId: string; request: LayoutRequest; layout: LayoutLook })
  | (PageFields & { app: string; sessionId: string; picture: ScreenshotRequest; screenshot: ScreenshotLook })

/**
 * Where an assertion looked, as the parent knows it: its app, the session of that app's page in this attempt, and the
 * document the parent last saw that page commit, with its title when it has one.
 */
type AssertionPage = PageFields & { app: string | undefined; sessionId?: string }

type SentAssertion = Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }>
type AssertionBody = Extract<EventBody, { type: 'assertion.passed' | 'assertion.failed' }>

/** The assertion as the parent writes it, or the protocol violation the test process committed by sending it. */
export type Judged = { ok: true; event: AssertionBody } | { ok: false; problem: string }

/**
 * The looks one attempt served its test process, and the parent's judgement of the assertions that name them. A
 * look's reference is its id, counted from `o1` within the attempt, and the session that served it: the test process
 * receives both with the look and sends both back with the assertion. Ids repeat from one attempt to the next, so the
 * session is what tells a look of this attempt from one an earlier attempt served: an assertion that sends back
 * another session is refused, as `ObservationScope` says, even when this attempt served a look with the same id, app
 * and locator. A reference needs both halves: an assertion that sends an id without its session is refused, as one
 * that sends a session without an id is, since an id alone could name a look of any attempt. A look is judged as it
 * was served; what the parent writes of it is redacted with every value known when the assertion comes, before
 * anything is quoted or cut, so a value learned after the look was served is hidden whole too.
 */
export class ServedObservations {
  readonly #served = new Map<string, ServedObservation>()
  readonly #redactor: Redactor | undefined

  constructor(redactor?: Redactor) {
    this.#redactor = redactor
  }

  /** Keeps a look the parent is about to answer with, and gives it the attempt's next id. */
  serve(served: ServedObservation): string {
    const id = formatObservationId(this.#served.size + 1)
    this.#served.set(id, served)
    return id
  }

  /**
   * Checks an assertion the test process sent, and writes it as the parent's own record. A locator assertion
   * must carry its check, and a passed one must name a look this attempt served, for its app and locator, on
   * which that check passes; an assertion that names a look must send back the session that served it. Its matcher,
   * expected text and comparison come from the check, its actual value, page and session from the look it names; one
   * that names no look is written with the session of the app it looked at. A value assertion names neither, and no
   * session; its pass is the test process's claim, though a pass of a locator or page matcher that names no look is
   * refused. A page address or title the test process sent is never kept.
   *
   * @example observations.judge(event, { app: 'web', pageUrl: 'http://127.0.0.1:4173/' })
   */
  judge(assertion: SentAssertion, page: AssertionPage): Judged {
    const { check, observationId, sessionId, pageUrl: _claimedPage, pageTitle: _claimedTitle, layout: _claimedLayout, ...claimed } = assertion
    const { locator } = assertion
    const problem = check === undefined ? undefined : checkRecordProblem(check)
    if (problem !== undefined) return refused(`sent ${assertion.type} with a check Retest cannot read: ${problem}`)
    if (check !== undefined && isScreenshotCheck(check)) return this.#judgeScreenshot(assertion, check, page)
    if (check !== undefined && isLayoutCheck(check)) return this.#judgeLayout(assertion, check, page)
    if (check !== undefined && isPageCheck(check)) {
      if (locator !== undefined) return refused(`sent ${assertion.type} for ${describeLocator(locator)} with ${check.matcher}, a check of the page`)
      return this.#judgePage(assertion, check, page)
    }
    if (locator === undefined) {
      if (check !== undefined || observationId !== undefined || sessionId !== undefined) return refused(`sent ${assertion.type} for a value, naming a look or a locator check, which only a locator assertion has`)
      if (claimed.type === 'assertion.passed' && decidedByLook(claimed.matcher)) {
        return refused(`sent assertion.passed for ${claimed.matcher} without the check it made or the look it rested on`)
      }
      return { ok: true, event: claimed.type === 'assertion.passed' ? { ...claimed, judgedBy: 'child' } : claimed }
    }
    const { matcher: _matcher, expected: _expected, actual: _actual, comparison: _comparison, ...kept } = claimed
    if (check === undefined) return refused(`sent ${assertion.type} for ${describeLocator(locator)} without the check it made`)
    const rule = locatorCheck(check)
    const recorded = locatorCheck(this.#redactLocatorCheck(check))
    const limit = recordedLimit(check.matcher)
    const judged = { matcher: recorded.matcher, expected: truncateText(recorded.expected, limit), ...(recorded.comparison === undefined ? {} : { comparison: recorded.comparison }) }
    if (observationId === undefined) {
      if (sessionId !== undefined) return refused(`sent the session ${quoteText(sessionId)} of a look without the look's id`)
      if (kept.type === 'assertion.passed') return refused(`sent assertion.passed for ${describeLocator(locator)} without naming the look it rested on`)
      return { ok: true, event: { ...kept, ...judged, actual: null, ...pageFields(page.pageUrl, page.pageTitle), ...sessionOf(page) } }
    }
    if (sessionId === undefined) return refused(`named the look ${quoteText(observationId)} without the session that served it`)
    const served = this.#served.get(observationId)
    if (served === undefined) return refused(`named the look ${quoteText(observationId)}, which Retest did not serve to this test`)
    if (!('locator' in served) || served.app !== page.app || !sameLocator(served.locator, locator)) {
      return refused(`named ${observationId}, ${describeServed(served)}, for an assertion on ${describeLocator(locator)} on ${page.app ?? 'no app'}`)
    }
    if (sessionId !== served.sessionId) {
      return refused(`named ${observationId} of the session ${quoteText(sessionId)}, but the session ${quoteText(served.sessionId)} served this test's ${observationId}`)
    }
    const { observation } = served
    if (kept.type === 'assertion.passed' && !rule.passes(observation)) {
      return refused(`sent assertion.passed for expect(${describeLocator(locator)}).${rule.matcher}(), which fails on ${observationId}, the look it named, where ${matched(observation.count)}`)
    }
    const actual = recorded.actual(this.#redactor?.redactObservation(observation) ?? observation)
    const written = { ...judged, actual: actual === null ? null : truncateText(actual, limit), observationId, ...pageFields(served.pageUrl, served.pageTitle), sessionId: served.sessionId }
    return { ok: true, event: kept.type === 'assertion.passed' ? { ...kept, ...written, judgedBy: 'parent', ...this.#neverMatched(served.app, locator, observation) } : { ...kept, ...written } }
  }

  // A pass on a look that found no element rests on absence alone, which a locator that matches nothing anywhere passes
  // too, so it is marked while no look this attempt served for that app and locator has found one.
  #neverMatched(app: string, locator: LocatorRecipe, observation: Observation): { neverMatched?: true } {
    if (observation.count > 0) return {}
    for (const served of this.#served.values()) {
      if ('locator' in served && served.app === app && served.observation.count > 0 && sameLocator(served.locator, locator)) return {}
    }
    return { neverMatched: true }
  }

  // A page assertion is judged as a locator assertion is, on a look at the page of its own app, as the test process
  // received it: whole and redacted. The event records the look's whole address, and its title as Retest records one.
  #judgePage(assertion: SentAssertion, check: PageCheckRecord, page: AssertionPage): Judged {
    const { check: _check, observationId, sessionId, pageUrl: _claimedPage, pageTitle: _claimedTitle, ...claimed } = assertion
    const { matcher: _matcher, expected: _expected, actual: _actual, comparison: _comparison, ...kept } = claimed
    const rule = pageCheckOf(check)
    const recorded = pageCheckOf(this.#redactor === undefined ? check : mapPageCheckText(check, (text) => this.#redactText(text)))
    const judged = { matcher: recorded.matcher, expected: truncateText(recorded.expected), comparison: recorded.comparison }
    if (observationId === undefined) {
      if (sessionId !== undefined) return refused(`sent the session ${quoteText(sessionId)} of a look without the look's id`)
      if (kept.type === 'assertion.passed') return refused(`sent assertion.passed for expect(page).${rule.matcher}() without naming the look it rested on`)
      return { ok: true, event: { ...kept, ...judged, actual: null, ...pageFields(page.pageUrl, page.pageTitle), ...sessionOf(page) } }
    }
    if (sessionId === undefined) return refused(`named the look ${quoteText(observationId)} without the session that served it`)
    const served = this.#served.get(observationId)
    if (served === undefined) return refused(`named the look ${quoteText(observationId)}, which Retest did not serve to this test`)
    if (!('page' in served) || served.app !== page.app) {
      return refused(`named ${observationId}, ${describeServed(served)}, for an assertion on the page of ${page.app ?? 'no app'}`)
    }
    if (sessionId !== served.sessionId) {
      return refused(`named ${observationId} of the session ${quoteText(sessionId)}, but the session ${quoteText(served.sessionId)} served this test's ${observationId}`)
    }
    const look = served.page
    if (kept.type === 'assertion.passed' && !rule.passes(look)) {
      return refused(`sent assertion.passed for expect(page).${rule.matcher}(), which fails on ${observationId}, the look it named`)
    }
    const shown = { ...look, url: look.url === null ? null : this.#redactText(look.url), title: look.title === null ? null : this.#redactText(look.title) }
    const actual = recorded.actual(shown)
    const pageRead = pageFields(shown.url ?? undefined, shown.title === null || shown.title === '' ? undefined : recordedTitle(shown.title))
    const written = { ...judged, actual: actual === null ? null : truncateText(actual), observationId, ...pageRead, sessionId: served.sessionId }
    const unmatched = check.matcher === 'toHaveSent' && sentMatchCount(check.request, look) === 0 ? { neverMatched: true as const } : {}
    return { ok: true, event: kept.type === 'assertion.passed' ? { ...kept, ...written, judgedBy: 'parent', ...unmatched } : { ...kept, ...written } }
  }

  // A layout assertion is judged on a layout look of its own app that measured what its check needs: the element it was
  // called on, the other element `toOverlap` compares it with, and the words `toHaveClippedText` reads. The event
  // records what that look measured, never what the test process says it measured.
  #judgeLayout(assertion: SentAssertion, check: LayoutCheckRecord, page: AssertionPage): Judged {
    const { check: _check, observationId, sessionId, pageUrl: _claimedPage, pageTitle: _claimedTitle, layout: _claimedLayout, ...claimed } = assertion
    const { matcher: _matcher, expected: _expected, actual: _actual, comparison: _comparison, ...kept } = claimed
    const { locator } = assertion
    const rule = layoutCheck(check)
    const subject = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).${rule.matcher}()`
    const onPage = check.matcher === 'toScrollHorizontally'
    if (onPage && locator !== undefined) return refused(`sent ${assertion.type} for ${describeLocator(locator)} with ${rule.matcher}, a check of the page`)
    if (!onPage && locator === undefined) return refused(`sent ${assertion.type} with ${rule.matcher} without the locator it measures`)
    const judged = { matcher: rule.matcher, expected: truncateText(this.#redactText(rule.expected)), comparison: rule.comparison }
    if (observationId === undefined) {
      if (sessionId !== undefined) return refused(`sent the session ${quoteText(sessionId)} of a look without the look's id`)
      if (kept.type === 'assertion.passed') return refused(`sent assertion.passed for ${subject} without naming the look it rested on`)
      return { ok: true, event: { ...kept, ...judged, actual: null, ...pageFields(page.pageUrl, page.pageTitle), ...sessionOf(page) } }
    }
    if (sessionId === undefined) return refused(`named the look ${quoteText(observationId)} without the session that served it`)
    const served = this.#served.get(observationId)
    if (served === undefined) return refused(`named the look ${quoteText(observationId)}, which Retest did not serve to this test`)
    if (!('layout' in served) || served.app !== page.app || !isDeepStrictEqual(served.request, layoutRequest(check, locator))) {
      return refused(`named ${observationId}, ${describeServed(served)}, for ${subject} on ${page.app ?? 'no app'}, which measures something else`)
    }
    if (sessionId !== served.sessionId) {
      return refused(`named ${observationId} of the session ${quoteText(sessionId)}, but the session ${quoteText(served.sessionId)} served this test's ${observationId}`)
    }
    const look = served.layout
    if (kept.type === 'assertion.passed' && !rule.passes(look)) return refused(`sent assertion.passed for ${subject}, which fails on ${observationId}, the look it named`)
    const actual = rule.actual(look)
    const written = { ...judged, actual: actual === null ? null : truncateText(actual), observationId, ...pageFields(served.pageUrl, served.pageTitle), sessionId: served.sessionId, layout: rule.measured(look) }
    return { ok: true, event: kept.type === 'assertion.passed' ? { ...kept, ...written, judgedBy: 'parent' } : { ...kept, ...written } }
  }

  // A screenshot assertion is judged on a picture look of its own app, taken for its element, its name and its
  // threshold. The event records how that picture stood against its baseline, never what the test process says it saw.
  #judgeScreenshot(assertion: SentAssertion, check: ScreenshotCheckRecord, page: AssertionPage): Judged {
    const { check: _check, observationId, sessionId, pageUrl: _claimedPage, pageTitle: _claimedTitle, layout: _claimedLayout, ...claimed } = assertion
    const { matcher: _matcher, expected: _expected, actual: _actual, comparison: _comparison, ...kept } = claimed
    const { locator } = assertion
    const rule = screenshotCheck(check)
    const subject = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).toHaveScreenshot()`
    const judged = { matcher: rule.matcher, expected: truncateText(this.#redactText(rule.expected)), comparison: rule.comparison }
    if (observationId === undefined) {
      if (sessionId !== undefined) return refused(`sent the session ${quoteText(sessionId)} of a look without the look's id`)
      if (kept.type === 'assertion.passed') return refused(`sent assertion.passed for ${subject} without naming the look it rested on`)
      return { ok: true, event: { ...kept, ...judged, actual: null, ...pageFields(page.pageUrl, page.pageTitle), ...sessionOf(page) } }
    }
    if (sessionId === undefined) return refused(`named the look ${quoteText(observationId)} without the session that served it`)
    const served = this.#served.get(observationId)
    if (served === undefined) return refused(`named the look ${quoteText(observationId)}, which Retest did not serve to this test`)
    if (!('screenshot' in served) || served.app !== page.app || !isDeepStrictEqual(served.picture, screenshotRequest(check, locator))) {
      return refused(`named ${observationId}, ${describeServed(served)}, for ${subject} on ${page.app ?? 'no app'}, which pictures something else`)
    }
    if (sessionId !== served.sessionId) {
      return refused(`named ${observationId} of the session ${quoteText(sessionId)}, but the session ${quoteText(served.sessionId)} served this test's ${observationId}`)
    }
    const look = served.screenshot
    if (kept.type === 'assertion.passed' && !rule.passes(look)) return refused(`sent assertion.passed for ${subject}, which fails on ${observationId}, the look it named`)
    const actual = rule.actual(look)
    const written = { ...judged, actual: actual === null ? null : truncateText(actual), observationId, ...pageFields(served.pageUrl, served.pageTitle), sessionId: served.sessionId, screenshot: rule.measured(look) }
    return { ok: true, event: kept.type === 'assertion.passed' ? { ...kept, ...written, judgedBy: 'parent' } : { ...kept, ...written } }
  }

  /**
   * The parent's own failure for a check on a look it served, when the check fails there, classed as the test process's
   * poller classes a check its time ran out on: `not_found` when a check about one element saw none, `ambiguous` when it
   * saw several, and `check_failed` otherwise; a page check is always `check_failed`. Undefined when the check passes
   * on the look, or the look is not one this attempt served for a check of that kind. What it quotes is redacted with
   * every value known now, and its details hold the expected and received values as the parent judged them.
   *
   * @example observations.lookFailure('o1', { matcher: 'toHaveText', text: 'Saved' })?.class // 'check_failed'
   */
  lookFailure(observationId: string, check: CheckRecord): Failure | undefined {
    const served = this.#served.get(observationId)
    if (served === undefined) return undefined
    if (isScreenshotCheck(check)) {
      if (!('screenshot' in served)) return undefined
      const rule = screenshotCheck(check)
      if (rule.passes(served.screenshot)) return undefined
      const reason = rule.unmet(served.screenshot, served.picture.locator)
      return { ...failure(reason.class, this.#redactText(reason.message)), details: judgedDetails(this.#redactText(rule.expected), rule.actual(served.screenshot), rule.comparison) }
    }
    if (isLayoutCheck(check)) {
      if (!('layout' in served)) return undefined
      const rule = layoutCheck(check)
      if (rule.passes(served.layout)) return undefined
      const reason = rule.unmet(served.layout, served.request.locator)
      return { ...failure(reason.class, this.#redactText(reason.message)), details: judgedDetails(this.#redactText(rule.expected), rule.actual(served.layout), rule.comparison) }
    }
    if (isPageCheck(check)) {
      if (!('page' in served) || pageCheckOf(check).passes(served.page)) return undefined
      const recorded = pageCheckOf(this.#redactor === undefined ? check : mapPageCheckText(check, (text) => this.#redactText(text)))
      const look = served.page
      const shown = { ...look, url: look.url === null ? null : this.#redactText(look.url), title: look.title === null ? null : this.#redactText(look.title) }
      return { ...failure('check_failed', recorded.mismatch(shown)), details: judgedDetails(recorded.expected, recorded.actual(shown), recorded.comparison) }
    }
    return 'locator' in served ? this.elementFailure(check, served) : undefined
  }

  /** `lookFailure` on a look at an element as the test process receives one, which Retest also takes on its own (R2). */
  elementFailure(check: LocatorCheckRecord, served: { readonly locator: LocatorRecipe; readonly observation: Observation }): Failure | undefined {
    if (locatorCheck(check).passes(served.observation)) return undefined
    const recorded = locatorCheck(this.#redactLocatorCheck(check))
    const observation = this.#redactor?.redactObservation(served.observation) ?? served.observation
    const shown = this.#redactor?.redactFields(locatorRecipeSchema, served.locator) ?? served.locator
    const locator = describeLocator(shown)
    const details = judgedDetails(recorded.expected, recorded.actual(observation), recorded.comparison)
    if (recorded.single && observation.count === 0) {
      const step = observation.emptyStep === undefined ? undefined : describeEmptyStep(shown, observation.emptyStep)
      return { ...failure('not_found', `${locator} matched no element.${step === undefined ? '' : ` ${step}`}`), details }
    }
    if (recorded.single && observation.count > 1) return { ...failure('ambiguous', `${locator} matched ${observation.count} elements, and ${recorded.matcher} needs exactly one.${describeMatches(observation.items)}`), details }
    const refused = observation.count === 1 ? recorded.refused?.(observation, locator) : undefined
    if (refused !== undefined) return { ...failure('unsupported', refused), details }
    return { ...failure('check_failed', recorded.mismatch(observation, locator)), details }
  }

  #redactLocatorCheck(check: LocatorCheckRecord): LocatorCheckRecord {
    return this.#redactor === undefined ? check : mapLocatorCheckText(check, (text) => this.#redactText(text))
  }

  #redactText(text: string): string {
    return this.#redactor?.redact(text) ?? text
  }
}

function refused(problem: string): Judged {
  return { ok: false, problem }
}

function describeServed(served: ServedObservation): string {
  if ('locator' in served) return `a look at ${describeLocator(served.locator)} on ${served.app}`
  if ('screenshot' in served) return `a picture of ${served.picture.locator === undefined ? 'the page' : describeLocator(served.picture.locator)} on ${served.app}`
  return 'page' in served ? `a look at the page of ${served.app}` : `a layout look on ${served.app}`
}

// The expected and received values of a check the parent judged, as a poller's failure details name them.
function judgedDetails(expected: string, actual: string | null, comparison: string | undefined): Record<string, FailureDetail> {
  return { expected: truncateText(expected), received: actual === null ? null : truncateText(actual), ...(comparison === undefined ? {} : { comparison }) }
}

function sessionOf(page: AssertionPage): { sessionId?: string } {
  return page.sessionId === undefined ? {} : { sessionId: page.sessionId }
}

/**
 * A look at the page as the parent keeps it when no redactor runs: its title cleaned as every title is, and not cut.
 *
 * @example cleanedLook({ url: 'http://127.0.0.1:4173/', title: '  Tasks ' }).title // 'Tasks'
 */
export function cleanedLook(look: PageObservation): PageObservation {
  return look.title === null ? look : { ...look, title: cleanTitle(look.title) ?? '' }
}

/**
 * A page as an event records it, each field only when it is known.
 *
 * @example pageFields('http://127.0.0.1:4173/done', undefined) // { pageUrl: 'http://127.0.0.1:4173/done' }
 */
export function pageFields(url: string | undefined, title: string | undefined): PageFields {
  return { ...(url === undefined ? {} : { pageUrl: url }), ...(title === undefined ? {} : { pageTitle: title }) }
}

// Two recipes are the same when they hold the same steps, picks and patterns, with keys in any order.
function sameLocator(first: LocatorRecipe, second: LocatorRecipe): boolean {
  return isDeepStrictEqual(first, second)
}

function matched(count: number): string {
  if (count === 0) return 'nothing matched'
  return count === 1 ? '1 element matched' : `${count} elements matched`
}
