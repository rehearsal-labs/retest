import type { DriverIdentity } from '../capabilities.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { ElementPoint } from '../../protocol/pointer.ts'
import { originAndPath } from '../../browser/page-url.ts'
import { notSupported } from '../capabilities.ts'

// The failures of the actions lane, in the words Retest's own drivers use, so a test reads the same failure whichever
// driver ran it. A check Playwright's wait gave up on is read from its call log; one Retest checks itself is read from
// the page (actions-world.ts).

/** A check an element can fail before it takes input, named as Retest's own drivers name it. */
export type Check = 'attached' | 'visible' | 'enabled' | 'editable' | 'stable' | 'in-view' | 'hit-target' | 'focused'

const becauseOf: Readonly<Record<Check, string>> = {
  attached: 'it was removed from the page while Retest checked it',
  visible: 'it is not visible',
  enabled: 'it is disabled',
  editable: 'it is read-only',
  stable: 'it kept moving',
  'in-view': 'it stays outside the viewport after scrolling',
  'hit-target': 'no element is at its centre',
  focused: 'it did not keep the keyboard focus',
}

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
 * Which element a failure speaks of, when not the action's only one (`subject`), and the point of it the action
 * presses, when the test named one (`at`, lane D3), in place of its centre.
 */
export type Where = { readonly subject?: Subject | undefined; readonly at?: ElementPoint | undefined }

/**
 * The failure for an element that failed `check` until the time ran out, having been sent nothing. `covering` names the
 * element at its centre, or at the point the test named, for a covered one.
 *
 * @example notReady("click getByTestId('save')", 'hit-target', '<div>', 500).message // "Could not click getByTestId('save') within 500 ms: another element, <div>, covers its centre."
 * @example notReady("click getByTestId('save')", 'hit-target', '<div>', 500, { at: { x: 4, y: 2 } }).message // "… another element, <div>, covers its point { x: 4, y: 2 }."
 */
export function notReady(action: string, check: Check, covering: string | null, waitedMs: number, { subject, at }: Where = {}): Failure {
  const spot = at === undefined ? 'centre' : `point { x: ${at.x}, y: ${at.y} }`
  if (covering === null && check === 'hit-target' && at !== undefined) return pointFailure(action, `no element is at its ${spot}`, { check, covering, waitedMs, at })
  if (covering !== null && at !== undefined) return pointFailure(action, `another element, ${covering}, covers its ${spot}`, { check, covering, waitedMs, at })
  const reason = covering === null ? becauseOf[check] : `another element, ${covering}, covers ${subject === undefined ? 'its centre' : `the centre of ${subject.named}`}`
  const said = subject === undefined || covering !== null ? reason : `${subject.named}: ${reason}`
  const details = subject === undefined ? { check, covering, waitedMs } : { element: subject.role, check, covering, waitedMs }
  return { class: 'not_actionable', message: `Could not ${action} within ${waitedMs} ms: ${said}.`, details }
}

// A press at a point of the element the test named that the point did not take, said with the point.
function pointFailure(action: string, reason: string, { check, covering, waitedMs, at }: { readonly check: Check; readonly covering: string | null; readonly waitedMs: number; readonly at: ElementPoint }): Failure {
  return { class: 'not_actionable', message: `Could not ${action} within ${waitedMs} ms: ${reason}.`, details: { check, covering, waitedMs, atX: at.x, atY: at.y } }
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
export type Unfit = { readonly reason: 'field' | 'multiline' | 'scripted' | 'checkable' | 'radio' | 'select' | 'multiple' | 'unreachable' | 'split'; readonly element: string }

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
    case 'multiline':
      return {
        class: 'unsupported',
        message: `Could not ${action} with a line break: it is ${element}, which holds one line. Use a textarea for text with \\n or \\r.`,
        details: { field: element },
      }
    case 'field':
      return { class: 'unsupported', message: `Could not ${action}: it is ${element}, and fill supports ${fieldKinds}.`, details: { field: element } }
    case 'scripted':
      return notSupported(driver, {
        capability: 'fill',
        cannot: `${action}, which is ${element}: Retest sets a date, time, range or colour field by script, and the step's record cannot say so yet`,
        instead: "Run this test on Retest's own Chromium driver, or fill the field once the record can say it was set by script.",
        details: { field: element },
      })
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
