import type { Failure } from '../protocol/failures.ts'

/**
 * The failure an engine without a double click gives a `click` with `clickCount` 2, naming the engine. Nothing is sent:
 * a double click is never sent as one click.
 *
 * @example doubleClickRefused('Firefox').message // 'A double click is not available on Firefox yet. Retest double-clicks on Chrome, Chromium and Edge.'
 */
export function doubleClickRefused(engine: string): Failure {
  return { class: 'unsupported', message: `A double click is not available on ${engine} yet. Retest double-clicks on Chrome, Chromium and Edge.`, details: { inputSent: false } }
}

/**
 * The failure an engine without a click at a point gives `clickAt`, naming the engine. Nothing is sent.
 *
 * @example clickAtRefused('WebKit').message // 'A click at a point is not available on WebKit yet. Retest clicks at a point on Chrome, Chromium and Edge.'
 */
export function clickAtRefused(engine: string): Failure {
  return { class: 'unsupported', message: `A click at a point is not available on ${engine} yet. Retest clicks at a point on Chrome, Chromium and Edge.`, details: { inputSent: false } }
}

/**
 * The failure of a double click on a page that emulates a touch screen, where every click is a tap and a person does
 * not double-tap to double-click. `action` names the action as messages do. Nothing is sent.
 *
 * @example doubleTapRefused("double-click getByTestId('row')").class // 'unsupported'
 */
export function doubleTapRefused(action: string): Failure {
  return { class: 'unsupported', message: `Could not ${action}: the page emulates a touch screen, where a click is a tap, and Retest does not double-tap.`, details: { inputSent: false } }
}
