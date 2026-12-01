import type { CommandResult } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import { ruleRefusal } from '../protocol/rules.ts'

// The failures of files given to a page: too many for an input, and a file picker nobody waited for (R8).

/** The refusal of more files than an input that takes one, before any is sent. */
export function oneFileOnly(described: string, given: number): Failure {
  const message = `Could not ${described}: it takes one file, and it was given ${given}. Pass one file, or add the multiple attribute to the input.`
  return { class: 'usage', message, details: { files: given, inputSent: false } }
}

// Each caller says what it can do about a picker, since a test, a Playwright test file and an agent session can each do
// something else: `withPickerAdvice` adds it.

/** The failure of an action during which the page opened a file picker nobody waited for, which was closed. */
export function pickerDuring(described: string): Failure {
  const message = `The page opened a file picker as Retest went to ${described}, and nothing was waiting for one. Retest closed the picker.`
  return { class: 'not_actionable', message, details: { picker: 'file', inputSent: true } }
}

/** The failure of an action after which the page opened a file picker nobody waited for, which was closed. */
export function pickerBefore(described: string): Failure {
  const message = `The page opened a file picker after the action before this one, and nothing was waiting for one. Retest closed the picker, and did not ${described}.`
  return { class: 'not_actionable', message, details: { picker: 'file', inputSent: false } }
}

/**
 * A command's answer with `advice` after the failure a file picker nobody waited for gave it, saying what the caller
 * can do about such a picker. Any other answer is returned as it is.
 *
 * @example withPickerAdvice(result, 'This agent session cannot give a page files.')
 */
export function withPickerAdvice(result: CommandResult, advice: string): CommandResult {
  if (result.ok || result.failure.details?.['picker'] !== 'file') return result
  return { ok: false, failure: pickerRefusal(result.failure, advice) }
}

/**
 * R8's refusal of a file picker nobody waited for, in the rule's form (lane C4): what the page opened and what Retest did,
 * then `advice`, what the caller can do about such a picker. The class and the facts stay as the page gave them.
 *
 * @example pickerRefusal(pickerDuring("click getByTestId('upload')"), 'Wrap the action in page.fileChooser().').details?.['rule'] // 'R8'
 */
export function pickerRefusal(failure: Failure, advice: string): Failure {
  return ruleRefusal('R8', { class: failure.class, happened: failure.message, todo: advice, details: failure.details, location: failure.location })
}

/**
 * The failure of a command about files on a page whose engine does not run it yet, naming where it was asked.
 *
 * @example filesRefused('upload', 'on Firefox').class // 'unsupported'
 */
export function filesRefused(what: 'upload' | 'chooser' | 'download', where: string): Failure {
  switch (what) {
    case 'upload':
      return { class: 'unsupported', message: `Retest gives a file input files on Chrome, Chromium, Firefox and WebKit only, and not ${where} yet, so it gave none.`, details: { inputSent: false } }
    case 'chooser':
      return { class: 'unsupported', message: `Retest catches a file picker on Chrome, Chromium, Firefox and WebKit only, and not ${where} yet, so it waited for none.` }
    case 'download':
      return { class: 'unsupported', message: `Retest saves downloads on Chrome, Chromium, Firefox and WebKit only, and not ${where} yet, so it waited for none.` }
  }
}
