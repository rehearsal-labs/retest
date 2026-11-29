import type { BrowserCommand } from '../../browser/contract.ts'
import type { TakenPicture } from '../../browser/screenshot.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { PageSession } from './session.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { notBuilt } from './not-built.ts'

// Lane B5, pictures and layout: the screenshot, the picture a screenshot check compares, the layout measure, and live
// frames for the recorder. The foundation built the screenshot of the viewport; the rest answers that it is not built
// yet. Live frames are left out of the page, so the run records that this page gives the recorder no frames; this lane
// adds `frameSource` to the page class once it is built.

const retryPauseMs = 20

/**
 * A PNG of the page's viewport within `timeoutMs`, as Playwright takes it by default. Sends no input. A page that cannot
 * be pictured throws a `BrowserError` with the failure.
 */
export async function screenshot(session: PageSession, timeoutMs: number): Promise<Uint8Array> {
  const call = new Call({ timeoutMs })
  const command = 'take a screenshot'
  const lost = session.lost()
  if (lost !== undefined) throw new BrowserError(connectionEnded(command, false, lost))
  for (;;) {
    try {
      return await session.page.screenshot({ type: 'png', timeout: call.deadline.commandTimeoutMs })
    } catch (error) {
      // A page between two documents, as between a failed navigation and its error page, is pictured once the next is there.
      if (isBetweenDocuments(error) && !call.deadline.reached && session.lost() === undefined) {
        await call.pause(retryPauseMs)
        continue
      }
      throw new BrowserError(failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
    }
  }
}

/** The picture a screenshot check compares: not built yet. */
export function takePicture(): Promise<TakenPicture> {
  return Promise.resolve({ ok: false, failure: notBuilt('A picture for toHaveScreenshot()') })
}

/** `observeLayout`, the measure the layout checks read: not built yet. */
export function observeLayout(_command: Extract<BrowserCommand, { kind: 'observeLayout' }>): CommandResult {
  return { ok: false, failure: notBuilt('The layout checks') }
}
