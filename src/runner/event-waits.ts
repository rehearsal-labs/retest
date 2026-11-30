import type { DriverIdentity, NamedCapability } from '../driver/capabilities.ts'
import type { Failure } from '../protocol/failures.ts'
import { notSupported } from '../driver/capabilities.ts'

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

// The capability each wait stands on.
const capabilityOf: Readonly<Record<WaitedEvent, NamedCapability>> = { dialog: 'dialogs', popup: 'windows', filechooser: 'filePicker', download: 'downloads' }

/**
 * The refusal of a `page.waitForEvent()` on a page of a driver that never built a wait set up before its action, as
 * Retest's own drivers did not: the one error, naming the capability the wait stands on, with the wrapping form to
 * write instead.
 *
 * @example eventWaitRefused('dialog', retestChromiumCapabilities).message // "Not supported: dialogs\nRetest's own Chromium driver cannot wait for one with page.waitForEvent('dialog'), set up before its action.\nWrap the action that opens it instead: page.dialog(() => button.click())."
 */
export function eventWaitRefused(event: WaitedEvent, driver: DriverIdentity): Failure {
  return notSupported(driver, {
    capability: capabilityOf[event],
    cannot: `wait for one with ${waitCall(event, true)}, set up before its action`,
    instead: `Wrap the action that opens it instead: ${wrapping[event]}.`,
  })
}
