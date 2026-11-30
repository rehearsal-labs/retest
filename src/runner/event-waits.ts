import type { Failure } from '../protocol/failures.ts'

// Waits set up with `page.waitForEvent()`, before their action (C-032). The Playwright driver arms a page for one the
// moment it arrives, before the command that opens what it waits for; Retest's own drivers never built that, so such a
// wait is refused there by name, and the wrapping forms stay theirs.

/** What a test can wait for with `page.waitForEvent()`. */
export type WaitedEvent = 'dialog' | 'popup' | 'filechooser' | 'download'

// The form that wraps the action, which every driver serves.
const wrapping: Readonly<Record<WaitedEvent, string>> = {
  dialog: 'page.dialog(() => button.click())',
  popup: 'page.popup(() => link.click())',
  filechooser: 'page.fileChooser(() => button.click())',
  download: 'page.download(() => link.click())',
}

/**
 * How messages write a wait: `page.waitForEvent('download')` when the test set it up before its action, or the wrapping
 * form's call otherwise.
 *
 * @example waitCall('filechooser', true) // "page.waitForEvent('filechooser')"
 */
export function waitCall(event: WaitedEvent, waitForEvent: boolean): string {
  if (waitForEvent) return `page.waitForEvent('${event}')`
  return event === 'filechooser' ? 'page.fileChooser()' : `page.${event}()`
}

/**
 * The refusal of a `page.waitForEvent()` on a page of Retest's own drivers, which never built a wait set up before its
 * action: unsupported, named, with the wrapping form to write instead.
 *
 * @example eventWaitRefused('dialog').message // "page.waitForEvent('dialog') runs on the Playwright driver, and this page runs on Retest's own driver. …"
 */
export function eventWaitRefused(event: WaitedEvent): Failure {
  return {
    class: 'unsupported',
    message: `${waitCall(event, true)} runs on the Playwright driver, and this page runs on Retest's own driver. Wrap the action that opens it instead: ${wrapping[event]}.`,
    details: { capability: 'waitForEvent', driver: 'retest' },
  }
}
