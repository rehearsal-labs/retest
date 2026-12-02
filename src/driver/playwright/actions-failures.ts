import type { DriverIdentity } from '../capabilities.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { ElementPoint } from '../../protocol/pointer.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { unreachedFailure, unreachedReasons, type ReachCheck } from '../../protocol/real-input.ts'
import { notSupported } from '../capabilities.ts'

// The failures of the actions lane, in Retest's own words, so a test reads the same failure on every engine. A check
// Playwright's wait gave up on is read from its call log; one Retest checks itself is read from the page
// (actions-world.ts).

/** A check an element can fail before it takes input, as Retest names it. */
export type Check = ReachCheck

// The lines Playwright's wait logs when an element fails one of its checks, in the words of release 1.65.1, which
// tests/unit/driver-playwright-actions-failures.test.ts holds.
const checkLines: readonly (readonly [RegExp, Check])[] = [
  [/^element is not visible$/, 'visible'],
  [/^element is not enabled$/, 'enabled'],
  [/^element is not editable$/, 'editable'],
  [/^element is not stable$/, 'stable'],
  [/ intercepts pointer events$/, 'hit-target'],
  [/^element is inert$/, 'hit-target'],
  [/^element is outside of the viewport$/, 'in-view'],
  [/^element is not attached to the DOM$/, 'attached'],
  [/^element was detached from the DOM, retrying$/, 'attached'],
]

// Playwright's WebKit refuses the mouse wheel on a page that emulates a phone's layout, before any input, in the words
// of release 1.65.1.
const mobileWheelRefusal = /^Mouse wheel is not supported in mobile WebKit$/

/**
 * The failure for a wheel Playwright's WebKit refused on a page laid out as a phone, or undefined for any other error's
 * first line. The driver declares `scroll` and cannot do it there, so it is the one error for `scroll`; the mouse moved
 * onto the element before the wheel was refused, so `inputSent` says what the call sent.
 *
 * @example mobileWheel('Mouse wheel is not supported in mobile WebKit', "scroll getByTestId('terms')", playwrightCapabilities('webkit'), true)?.class // 'unsupported'
 */
export function mobileWheel(said: string, action: string, driver: DriverIdentity, inputSent: boolean): Failure | undefined {
  return mobileWheelRefusal.test(said) ? noMobileWheel(action, driver, inputSent) : undefined
}

/**
 * The one error for a wheel on a WebKit page laid out as a phone, which Playwright's WebKit turns no wheel on.
 *
 * @example noMobileWheel("scroll getByTestId('terms')", playwrightCapabilities('webkit'), false).details?.capability // 'scroll'
 */
export function noMobileWheel(action: string, driver: DriverIdentity, inputSent: boolean): Failure {
  const refused = notSupported(driver, {
    capability: 'scroll',
    cannot: `${action} with the mouse wheel on a page laid out as a phone, which Playwright does not support on WebKit`,
    instead: 'Scroll with keys there, give this WebKit target a screen with isMobile false, or run it on Chromium.',
  })
  return { ...refused, details: { ...refused.details, inputSent } }
}

/**
 * The check Playwright's wait last found the element failing, from its call log as plain lines, or undefined when the
 * log names none.
 *
 * @example lastFailedCheck(['attempting click action', 'element is not visible', 'retrying click action']) // 'visible'
 */
export function lastFailedCheck(lines: readonly string[]): Check | undefined {
  for (const line of [...lines].reverse()) {
    const found = checkLines.find(([pattern]) => pattern.test(line))
    if (found !== undefined) return found[1]
  }
  return undefined
}

/** An element that is not the action's only one, as a drag's source or target, by its role and as failures name it. */
export type Subject = { readonly role: 'source' | 'target'; readonly named: string }

/**
 * Which element a failure speaks of, when not the action's only one (`subject`), the point of it the action presses,
 * when the test named one (`at`, lane D3), in place of its centre, whether its input is a key or the focus (`key`), whose
 * checks are Retest's own, so R7 names them (D151), and whether Retest's guard stopped a press at the cover the failure
 * names (`stopped`), which R7 names too. `recipe` is the command's own locator, which a wait before input asks, inside a
 * pinned command, whether another element took the pinned one's place.
 */
export type Where = { readonly subject?: Subject | undefined; readonly at?: ElementPoint | undefined; readonly key?: true; readonly stopped?: true; readonly recipe?: LocatorRecipe }

/**
 * The failure for an element that failed `check` until the time ran out, having been sent nothing. `covering` names the
 * element at its centre, or at the point the test named, for a covered one.
 *
 * @example notReady("click getByTestId('save')", 'hit-target', '<div>', 500).message // "Could not click getByTestId('save') within 500 ms: another element, <div>, covers its centre."
 * @example notReady("click getByTestId('save')", 'hit-target', '<div>', 500, { at: { x: 4, y: 2 } }).message // "… another element, <div>, covers its point { x: 4, y: 2 }."
 */
export function notReady(action: string, check: Check, covering: string | null, waitedMs: number, { subject, at, key, stopped }: Where = {}): Failure {
  const ruled = { ...(key === true ? { key } : {}), ...(stopped === true ? { stopped } : {}) }
  // Lane D3: a press at a point of the element the test named, said with the point, in R7's form for a cover the guard
  // stopped a press at (D151).
  if (at !== undefined && check === 'hit-target') {
    const spot = `point { x: ${at.x}, y: ${at.y} }`
    const said = covering === null ? `no element is at its ${spot}` : `another element, ${covering}, covers its ${spot}`
    return unreachedFailure({ action, check, said, covered: covering !== null, ...ruled, waitedMs, details: { check, covering, waitedMs, atX: at.x, atY: at.y } })
  }
  const reason = covering === null ? unreachedReasons[check] : `another element, ${covering}, covers ${subject === undefined ? 'its centre' : `the centre of ${subject.named}`}`
  const said = subject === undefined || covering !== null ? reason : `${subject.named}: ${reason}`
  const details = subject === undefined ? { check, covering, waitedMs } : { element: subject.role, check, covering, waitedMs }
  // In the words every web driver shares, in R7's form where Retest itself refused or stopped the input (lane C4, D151).
  return unreachedFailure({ action, check, said, covered: covering !== null, ...ruled, waitedMs, details })
}

/**
 * What a look at an element's centre found once a wait for it ran out: another element there, named; no element there;
 * the element itself, since what covered it had gone; another check it failed first; or no answer, as on a loaded
 * machine.
 */
export type CentreRead =
  | { readonly kind: 'covered'; readonly by: string }
  | { readonly kind: 'nothing' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'failed'; readonly check: Check }
  | { readonly kind: 'unread' }

/**
 * The failure for an element Playwright's wait found would not take a press at its centre, or at the point the test
 * named, until its time ran out, from a look at it then. It says only what the look found: the element on top, named; no
 * element; a cover gone by the time Retest looked; or a look that gave no answer, never "no element" for a look that
 * could not tell.
 *
 * @example centreFailure("click getByTestId('pay')", { kind: 'unread' }, 10000).message // "Could not click getByTestId('pay') within 10000 ms: another element would take a press at its centre, and Retest could not read in time which."
 */
export function centreFailure(action: string, centre: CentreRead, waitedMs: number, where: Where = {}): Failure {
  if (centre.kind === 'covered') return notReady(action, 'hit-target', centre.by, waitedMs, where)
  if (centre.kind === 'nothing') return notReady(action, 'hit-target', null, waitedMs, where)
  if (centre.kind === 'failed') return notReady(action, centre.check, null, waitedMs, where)
  const { subject, at } = where
  const spot = at === undefined ? 'centre' : `point { x: ${at.x}, y: ${at.y} }`
  const reason = centre.kind === 'unread'
    ? `another element would take a press at its ${spot}, and Retest could not read in time which`
    : `another element would take a press at its ${spot} until the time ran out, and was gone when Retest looked`
  const said = subject === undefined ? reason : `${subject.named}: ${reason}`
  const place = at === undefined ? {} : { atX: at.x, atY: at.y }
  const details = { ...(subject === undefined ? {} : { element: subject.role }), check: 'hit-target', covering: null, centre: centre.kind === 'unread' ? 'unread' : 'cleared', waitedMs, ...place }
  return unreachedFailure({ action, check: 'hit-target', said, covered: true, waitedMs, details })
}

/**
 * The failure for input that waits for the page to open the document it is on its way to, and whose time ran out
 * first.
 *
 * @example stillOpening('press a', 'press', 'http://127.0.0.1:5/next?x=1', 1000).details?.['url'] // 'http://127.0.0.1:5/next'
 */
export function stillOpening(action: string, verb: string, opening: string, waitedMs: number): Failure {
  const parsed = URL.parse(opening)
  const url = parsed === null ? opening : originAndPath(parsed)
  return {
    class: 'not_actionable',
    message: `Could not ${action} within ${waitedMs} ms: the page was still opening ${url}, and Retest does not ${verb} in a document about to be replaced.`,
    details: { check: 'navigation', url, waitedMs },
  }
}

/** What a fit read refuses before any input, as the engine names it. */
export type Unfit = { readonly reason: 'field' | 'checkable' | 'radio' | 'select' | 'multiple' | 'unreachable' | 'split'; readonly element: string }

const fieldKinds = 'a textarea, an element the page lets a person type into (contenteditable), or an input of type text, search, email, url, tel, password or number'
const checkableKinds = 'a checkbox, a radio button, or an element whose role is checkbox, radio, switch, menuitemcheckbox or menuitemradio'

/**
 * The failure for an element the action does not take, which fails at once: `action` as failures name it, such as
 * "fill getByTestId('agree')", and `verb`, the method the test called. Where the driver, not the element, is short, as
 * for a field Retest would set by script or a list WebKit's keys cannot choose from, it is the one error, naming `driver`.
 *
 * @example unfit("fill getByTestId('agree')", 'fill', { reason: 'field', element: '<input type="checkbox">' }, playwrightCapabilities('chromium')).class // 'unsupported'
 */
export function unfit(action: string, verb: string, { reason, element }: Unfit, driver: DriverIdentity): Failure {
  switch (reason) {
    case 'field':
      return { class: 'unsupported', message: `Could not ${action}: it is ${element}, and fill supports ${fieldKinds}.`, details: { field: element } }
    case 'checkable':
      return { class: 'unsupported', message: `Could not ${action}: it is ${element}, and ${verb}() works on ${checkableKinds}.`, details: { element } }
    case 'radio':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is a radio button, ${element}. A person unchecks a radio button by choosing another one, so check that one instead.`,
        details: { element },
      }
    case 'select':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is ${element}, and select() chooses from a <select> element. Choose from a list the page draws itself with click().`,
        details: { element },
      }
    case 'multiple':
      return { class: 'usage', message: `Could not ${action}: it is ${element}, which takes one option, and select() was given a list. Pass one option, not a list.`, details: { element } }
    case 'split':
      return notSupported(driver, {
        capability: 'selectOption',
        cannot: `${action}, which is ${element}: on WebKit a person chooses several options of a list with keys only as one unbroken run, which these options are not`,
        instead: 'Choose options next to each other, or run this test on Chromium or Firefox.',
        details: { element },
      })
    case 'unreachable':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is ${element}, and no key a person can press there reaches what was asked, such as an option with no label to type or a hidden option. Retest typed nothing.`,
        details: { element },
      }
  }
}
