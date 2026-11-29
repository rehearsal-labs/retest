import type { InputDispatch } from '../../browser/contract.ts'

/**
 * How far an action's input got when the Playwright call Retest handed it to threw. Playwright waits for the element
 * and acts in one call, and says how far it got only in the free text of its error, so every failure after the hand-over
 * counts as input that may have arrived (R4): never as input that was not sent. Probe A2 measures which of Playwright's
 * answers prove that nothing went; this function is where that finer rule goes, pinned by a test to the exact release.
 *
 * @example inputAfterFailure(new Error('locator.click: Timeout 500ms exceeded.')) // 'unknown'
 */
export function inputAfterFailure(_error: unknown): Exclude<InputDispatch, 'sent'> {
  return 'unknown'
}
