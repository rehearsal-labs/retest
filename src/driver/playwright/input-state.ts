import type { InputDispatch } from '../../browser/contract.ts'

// How far an action's input got when the Playwright call Retest handed it to threw (R4). Playwright waits for the
// element and acts in one call, and says how far it got only in its call log: the lines it attaches to the error as
// `log`. Probe A2 measured the rule below on Playwright 1.63.0, 1.64.1 and 1.65.1, on Chromium, Firefox and WebKit, on
// Linux, macOS and Windows, across 1,449 failures, and it never read "not sent" when input had gone. Playwright logs
// each of these lines before it sends the input it names, so a call log without the line, made only of lines Playwright
// logs before input, proves the call sent nothing; a line the rule does not know leaves it unknown.
// `tests/integration/driver-playwright-actions-input-signs.test.ts` pins every sign this rule reads to the release
// package.json pins, and fails when a release changes one.

/** A Playwright action whose call log this file reads, or a pointer action that holds keys through its press. */
export type InputAction = 'click' | 'dblclick' | 'hover' | 'tap' | 'check' | 'dragTo' | 'press' | 'fill' | 'setInputFiles' | KeysHeldThrough

/**
 * A pointer action that holds keys, such as Shift, through its press (lane D3). Playwright presses them after the last
 * line it logs before input, `done scrolling`, and before `performing <name> action`, so a call log that stops there
 * may have sent them.
 */
export type KeysHeldThrough = { readonly action: 'click' | 'dblclick' | 'hover' | 'tap'; readonly holding: readonly string[] }

/** How far input got, and why the rule says so, in words for a test or a log. */
export type InputReading = { readonly state: InputDispatch; readonly reason: string }

// The line each pointer action logs just before it sends its first input, and its last line once all of it went.
const performingLine = /^performing (.+) action$/
const doneLine = /^(?:trial )?(.+) action done$/

// Fill logs this line, then checks the field and puts the text in, in one step that logs nothing between.
const fillCheckLine = 'waiting for element to be visible, enabled and editable'

// The lines Playwright logs when that check fails, so no text went. Any other line after it, such as
// "operation was aborted: …" when the runner stops the action, says nothing about the text.
const fillCheckFailed = /^element (?:is not [a-z]+|is outside of the viewport|is inert|was detached from the DOM, retrying)$/

// Press logs this line once the element is found, then focuses it by script and sends the keys.
const pressLine = /^elementHandle\.press\(/

// The last line a pointer action logs before input; a pointer action that holds keys presses them right after it.
const doneScrollingLine = 'done scrolling'

// The lines Playwright 1.65.1 logs before any input of an action, while it looks for the element and waits for it. A
// call log of these lines alone proves nothing went. Any other line, as a later release's wording of the line the rule
// reads, leaves the outcome unknown, never "not sent" (review of phase B, finding 6).
const beforeInputLines: readonly RegExp[] = [
  /^waiting /,
  /^locator resolved to /,
  /^attempting .+ action$/,
  /^retrying .+ action(, attempt #\d+)?$/,
  /^element is (visible|not visible|not enabled|not editable|not stable|outside of the viewport|not attached to the DOM|inert)/,
  /^element was detached from the DOM, retrying$/,
  /^scrolling into view if needed$/,
  /^done scrolling$/,
  / intercepts pointer events$/,
  /^operation was aborted/,
]

// The reading of a call log that holds no line of input: not sent when every line is one Playwright logs before input,
// and unknown when a line is one the rule does not know.
function noInputLine(lines: readonly string[], missing: string): InputReading {
  const unknownLine = lines.find((line) => !beforeInputLines.some((pattern) => pattern.test(line)))
  return unknownLine === undefined ? { state: 'not_sent', reason: missing } : { state: 'unknown', reason: `a line the rule does not know: ${unknownLine}` }
}

// Errors Playwright raises before any input, whatever the call log holds, read from the error's first line.
const refusedBeforeInput = [
  /strict mode violation/,
  /Node is not an HTMLInputElement/,
  /Non-multiple file input can only accept single file/,
  /does not support directories/,
  /\[webkitdirectory\] input requires/,
  /Cannot uncheck radio button/,
]

/**
 * Thrown in place of what Playwright threw when Retest itself stopped the call because the page was lost while it
 * acted, and Playwright's answer came without its call log: Playwright may already have sent the input, so it counts
 * as unknown.
 */
export class InputMayHaveGone extends Error {
  override readonly name = 'InputMayHaveGone'
}

/**
 * How far the input of `action` got when Playwright threw `error`, by the rule of probe A2. Without an action, as for
 * a call to Playwright's keyboard or mouse, which keeps no call log, input that was handed over counts as unknown.
 *
 * @example inputAfterFailure(timeoutWithLog(['attempting click action', 'element is not visible']), 'click') // 'not_sent'
 * @example inputAfterFailure(new Error('keyboard.press: Target crashed')) // 'unknown'
 */
export function inputAfterFailure(error: unknown, action?: InputAction): InputDispatch {
  if (action === undefined) return 'unknown'
  return readInputState(action, error).state
}

/**
 * The rule itself: from what Playwright's error says, how far the input of `action` got, and why.
 *
 * 1. An error Playwright raises before any input, by its first line: not sent.
 * 2. No call log: the call never ran in Playwright, so not sent.
 * 3. `press`: a line `elementHandle.press(…)` means keys may have gone, so unknown; none, not sent (see the last rule).
 * 4. `fill`: the last line `waiting for element to be visible, enabled and editable`, followed by a line that says why
 *    the check failed, or no such line: not sent; followed by anything else, or by nothing: unknown.
 * 5. `setInputFiles`: a line `locator resolved to …` means the files may have been set, so unknown; none, not sent
 *    (see the last rule).
 * 6. Every pointer action: the last line `performing <name> action`; none, not sent; a later `<name> action done`,
 *    sent; otherwise unknown. A `check` whose click went and whose box did not change is sent.
 * 7. A call log with none of the lines 3, 5 and 6 read is "not sent" only when every line in it is one Playwright logs
 *    before any input (`beforeInputLines`); a line the rule does not know, as a later release's wording, is unknown.
 * 8. A pointer action that holds keys reads as its action does, except that "not sent" from a call log whose last line
 *    is `done scrolling` is unknown: Playwright presses the keys right after that line.
 *
 * @example readInputState('fill', timeoutWithLog([fillCheckLine, 'element is not editable'])).state // 'not_sent'
 * @example readInputState({ action: 'click', holding: ['Shift'] }, timeoutWithLog(['done scrolling'])).state // 'unknown'
 */
export function readInputState(action: InputAction, error: unknown): InputReading {
  if (typeof action === 'object') return holdingKeys(action, error)
  if (error instanceof InputMayHaveGone) return { state: 'unknown', reason: 'Retest stopped the call as the page was lost, and Playwright said nothing of how far it got' }
  const first = firstLine(error)
  if (refusedBeforeInput.some((pattern) => pattern.test(first))) return { state: 'not_sent', reason: 'an error Playwright raises before any input' }
  const lines = callLog(error)
  if (lines.length === 0) return { state: 'not_sent', reason: 'no call log: the call never ran in Playwright' }
  if (action === 'press') {
    return lines.some((line) => pressLine.test(line))
      ? { state: 'unknown', reason: 'the call log reached elementHandle.press, after which keys go' }
      : noInputLine(lines, 'the call log never reached elementHandle.press')
  }
  if (action === 'fill') {
    const at = lines.lastIndexOf(fillCheckLine)
    if (at < 0) return { state: 'not_sent', reason: 'the call log never reached the last check before the text goes in' }
    const next = lines[at + 1] ?? ''
    if (fillCheckFailed.test(next)) return { state: 'not_sent', reason: `the last check failed: ${next}` }
    return { state: 'unknown', reason: 'the last check passed or was cut short, and the text goes in right after it' }
  }
  if (action === 'setInputFiles') {
    return lines.some((line) => line.startsWith('locator resolved to'))
      ? { state: 'unknown', reason: 'the call log found the input, after which the files are set' }
      : noInputLine(lines, 'the call log never found the input')
  }
  if (action === 'check' && /Clicking the checkbox did not change its state/.test(first)) return { state: 'sent', reason: 'the click went and the box did not change' }
  let lastPerforming = -1
  for (const [index, line] of lines.entries()) if (performingLine.test(line)) lastPerforming = index
  if (lastPerforming < 0) return noInputLine(lines, 'no "performing … action" line in the call log')
  const name = performingLine.exec(lines[lastPerforming] ?? '')?.[1]
  const done = lines.slice(lastPerforming + 1).some((line) => doneLine.exec(line)?.[1] === name)
  return done ? { state: 'sent', reason: `"${name} action done" follows the last "performing" line` } : { state: 'unknown', reason: `"performing ${name} action" with no "done" after it` }
}

// Rule 8: the keys go after `done scrolling`, before the line that says the action is performed.
function holdingKeys({ action, holding }: KeysHeldThrough, error: unknown): InputReading {
  const reading = readInputState(action, error)
  if (reading.state !== 'not_sent' || callLog(error).at(-1) !== doneScrollingLine) return reading
  return { state: 'unknown', reason: `the call log stops at "${doneScrollingLine}", after which Playwright presses ${holding.join(' and ')}` }
}

/**
 * The call log Playwright attaches to an error, as plain lines: from its `log` field, a field at run time that the
 * public types do not declare, or, when that is missing, from the message's "Call log:" section, colour codes removed.
 * Each line loses its compression marks, so `  - performing click action` and `  3 × retrying` read plain.
 *
 * @example callLog(Object.assign(new Error('locator.click: Timeout 50ms exceeded.'), { log: ['  - waiting for locator("#a")'] })) // ['waiting for locator("#a")']
 */
export function callLog(error: unknown): string[] {
  if (!(error instanceof Error)) return []
  const log: unknown = Reflect.get(error, 'log')
  if (Array.isArray(log) && log.every((line): line is string => typeof line === 'string')) return plainLines(log)
  const at = error.message.indexOf('\nCall log:\n')
  if (at < 0) return []
  return plainLines(error.message.slice(at + '\nCall log:\n'.length).replace(/\u001b\[[0-9;]*m/g, '').split('\n'))
}

/**
 * A call-log line without its compression marks.
 *
 * @example plainLine('    2 × waiting for element to be visible, enabled and stable') // 'waiting for element to be visible, enabled and stable'
 */
export function plainLine(line: string): string {
  return line
    .trim()
    .replace(/^\d+ × /, '')
    .replace(/^- /, '')
    .trim()
}

function plainLines(lines: readonly string[]): string[] {
  return lines.map(plainLine).filter((line) => line.length > 0)
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0] ?? ''
}
