import type { Failure } from '../../protocol/failures.ts'
import type { GuardReading, GuardedInput } from './actions-guard.ts'
import { originAndPath } from '../../browser/page-url.ts'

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

/**
 * The failure for an element that failed `check` until the time ran out, having been sent nothing. `covering` names the
 * element at its centre for a covered one. `subject` is said for the element when it is not the action's only one, as
 * a drag's source or target.
 *
 * @example notReady("click getByTestId('save')", 'hit-target', '<div>', 500).message // "Could not click getByTestId('save') within 500 ms: another element, <div>, covers its centre."
 */
export function notReady(action: string, check: Check, covering: string | null, waitedMs: number, subject?: { readonly role: 'source' | 'target'; readonly named: string }): Failure {
  const reason = covering === null ? becauseOf[check] : `another element, ${covering}, covers ${subject === undefined ? 'its centre' : `the centre of ${subject.named}`}`
  const said = subject === undefined || covering !== null ? reason : `${subject.named}: ${reason}`
  const details = subject === undefined ? { check, covering, waitedMs } : { element: subject.role, check, covering, waitedMs }
  return { class: 'not_actionable', message: `Could not ${action} within ${waitedMs} ms: ${said}.`, details }
}

/**
 * The failure for an action the guard stopped, or for a press that never reached the element's document, or undefined
 * when the guard saw nothing that fails it (actions-guard.ts says when each applies). `done` is whether Playwright
 * answered that it finished the input.
 *
 * @example guardFailure("click getByTestId('save')", input, { armed: true, stopped: [{ event: 'pointerdown', element: '<div>', instead: 'pointer' }] }, false)?.class // 'not_actionable'
 */
export function guardFailure(action: string, input: GuardedInput, reading: GuardReading, done: boolean): Failure | undefined {
  const last = reading.stopped.at(-1)
  const dropStopped = input.kind === 'pointer' && input.action === 'dragTo' && last !== undefined && releaseEvents.includes(last.event)
  if (last !== undefined && (input.kind !== 'pointer' || !done || dropStopped)) return stoppedFailure(action, input, last.event, last.element)
  if (input.kind === 'pointer' && done && reading.reachedDocument === false) {
    const at = reading.at ?? 'another document'
    const named = action.replace(/^\S+ /, '')
    return {
      class: 'outcome_unknown',
      message: `Retest pressed at the centre of ${named}, but the press never reached the element's document, and ${at} is at that point. Retest cannot tell what received the ${input.action === 'tap' ? 'tap' : 'click'}.`,
      details: { at },
    }
  }
  return undefined
}

// The events of a press's release, and of a drag's drop.
const releaseEvents: readonly string[] = ['pointerup', 'mouseup', 'touchend', 'drop', 'dragend']

function stoppedFailure(action: string, input: GuardedInput, event: string, element: string): Failure {
  if (input.kind === 'pointer') {
    const drag = input.action === 'dragTo'
    const what = drag ? 'the press and its release' : 'the click'
    if (event === 'pointerup' || event === 'mouseup' || event === 'touchend') {
      return {
        class: 'not_actionable',
        message: `Could not ${action}: it took the press, but another element, ${element}, took the release. Retest stopped the release and ${drag ? 'the drop' : 'the click'} before the page received them.`,
        details: { check: 'hit-target', interceptedBy: element, event },
      }
    }
    return {
      class: 'not_actionable',
      message: `Could not ${action}: another element, ${element}, was on top of it when Retest pressed. Retest stopped ${what} before the page received ${drag ? 'them' : 'it'}.`,
      details: { check: 'hit-target', interceptedBy: element, event },
    }
  }
  const typed = input.kind === 'text' ? 'before Retest typed. Retest stopped the typing' : 'before the key arrived. Retest stopped the key'
  return {
    class: 'not_actionable',
    message: `Could not ${action}: the keyboard focus moved to another element, ${element}, ${typed} before the page received it.`,
    details: { check: 'focused', focus: element, event },
  }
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
export type Unfit = { readonly reason: 'field' | 'multiline' | 'scripted' | 'checkable' | 'radio' | 'select' | 'multiple' | 'unreachable'; readonly element: string }

const fieldKinds = 'a textarea, an element the page lets a person type into (contenteditable), or an input of type text, search, email, url, tel, password or number'
const checkableKinds = 'a checkbox, a radio button, or an element whose role is checkbox, radio, switch, menuitemcheckbox or menuitemradio'

/**
 * The failure for an element the action does not take, which fails at once: `action` as failures name it, such as
 * "fill getByTestId('agree')", and `verb`, the method the test called.
 *
 * @example unfit("fill getByTestId('agree')", 'fill', { reason: 'field', element: '<input type="checkbox">' }).class // 'unsupported'
 */
export function unfit(action: string, verb: string, { reason, element }: Unfit): Failure {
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
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is ${element}. Retest sets a date, time, range or colour field by script, and on the Playwright driver the step's record cannot say so yet, so Retest does not fill it.`,
        details: { field: element, driver: 'playwright' },
      }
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
    case 'unreachable':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is ${element}, and no key a person can press there reaches what was asked, such as an option with no label to type or a hidden option. Retest typed nothing.`,
        details: { element },
      }
  }
}
