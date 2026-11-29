// The rule the probe proposes for the Playwright driver: from what Playwright's error says, how far the input got.
// It reads only what a driver can read: the error and its call log. The report checks it against what really happened.

import type { ActionName, ErrorFacts } from './types.ts'
import { callLog } from './call-log.ts'

export type InputState = 'not_sent' | 'sent' | 'unknown'

export type Reading = { state: InputState; reason: string }

/** The line each pointer action logs just before it sends its first input, and its last line once all input was answered. */
const PERFORMING = /^performing (.+) action$/
const DONE = /^(?:trial )?(.+) action done$/

/** Fill logs this line, then checks the field and puts the text in, in one step that logs nothing more. */
const FILL_CHECK = 'waiting for element to be visible, enabled and editable'

/** Press logs this line once the element is found, then focuses it by script and sends the keys. */
const PRESS_LINE = /^elementHandle\.press\(/

/** Errors Playwright raises before any input, whatever the call log holds. */
const REFUSED_BEFORE_INPUT = [
  /strict mode violation/,
  /Node is not an HTMLInputElement/,
  /Non-multiple file input can only accept single file/,
  /does not support directories/,
  /\[webkitdirectory\] input requires/,
  /Cannot uncheck radio button/,
]

export function readInputState(action: ActionName, error: ErrorFacts | null): Reading {
  if (error === null) return { state: 'sent', reason: 'Playwright answered that the action is done' }
  if (REFUSED_BEFORE_INPUT.some((pattern) => pattern.test(error.firstLine))) {
    return { state: 'not_sent', reason: 'an error Playwright raises before any input' }
  }
  const lines = callLog(error)
  if (lines.length === 0) return { state: 'not_sent', reason: 'no call log: the call never ran in Playwright' }
  if (action === 'press') {
    return lines.some((line) => PRESS_LINE.test(line))
      ? { state: 'unknown', reason: 'the call log reached elementHandle.press, after which keys go' }
      : { state: 'not_sent', reason: 'the call log never reached elementHandle.press' }
  }
  if (action === 'fill') {
    const at = lines.lastIndexOf(FILL_CHECK)
    if (at < 0) return { state: 'not_sent', reason: 'the call log never reached the last check before the text goes in' }
    if (at === lines.length - 1) return { state: 'unknown', reason: 'the call log ends at the last check, after which the text goes in' }
    return { state: 'not_sent', reason: `the last check failed: ${lines[at + 1] ?? ''}` }
  }
  if (action === 'setInputFiles') {
    return lines.some((line) => line.startsWith('locator resolved to'))
      ? { state: 'unknown', reason: 'the call log found the input, after which the files are set' }
      : { state: 'not_sent', reason: 'the call log never found the input' }
  }
  if (action === 'check' && /Clicking the checkbox did not change its state/.test(error.firstLine)) {
    return { state: 'sent', reason: 'the click went and the box did not change' }
  }
  let lastPerforming = -1
  for (let index = 0; index < lines.length; index++) if (PERFORMING.test(lines[index] ?? '')) lastPerforming = index
  if (lastPerforming < 0) return { state: 'not_sent', reason: 'no "performing … action" line in the call log' }
  const name = PERFORMING.exec(lines[lastPerforming] ?? '')?.[1]
  const done = lines.slice(lastPerforming + 1).some((line) => DONE.exec(line)?.[1] === name)
  return done
    ? { state: 'sent', reason: `"${name} action done" follows the last "performing" line` }
    : { state: 'unknown', reason: `"performing ${name} action" with no "done" after it` }
}
