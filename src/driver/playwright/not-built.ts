import type { Failure } from '../../protocol/failures.ts'
import { BrowserError } from '../../browser/browser-error.ts'

// What the Playwright driver answers for a member of the contract no lane has built yet: the failure a driver gives
// today for something it lacks, `unsupported`, naming the member. Never a silent skip and never a made-up answer. Each
// lane replaces its own uses of it as it builds the member.

/**
 * The failure for a member the Playwright driver does not have yet.
 *
 * @example notBuilt('dragTo()').message // 'dragTo() is not built yet on the Playwright driver.'
 */
export function notBuilt(member: string): Failure {
  return { class: 'unsupported', message: `${member} is not built yet on the Playwright driver.`, details: { member, driver: 'playwright' } }
}

/** The same failure as an error, for a member that answers by throwing, such as `captureState` or `newPage`. */
export function notBuiltError(member: string): BrowserError {
  return new BrowserError(notBuilt(member))
}
