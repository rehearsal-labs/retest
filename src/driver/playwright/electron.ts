import type { Failure } from '../../protocol/failures.ts'
import { notBuilt } from './not-built.ts'

// Lane B8, Electron (V2): an Electron app on Playwright's Electron support, with Retest's own environment list, a
// fresh data folder, the sandbox on and the fake keychain on macOS. Not built yet. With RETEST_DRIVER=playwright an
// Electron target fails its setup with this lane's sentence, so no Electron test runs on the old driver while the
// switch says every web target runs on Playwright. The browser pool asks this file, and only this file, what an
// Electron target gets on the Playwright driver.

/** Why an Electron target does not start on the Playwright driver yet. */
export function electronRefusal(app: string, target: string): Failure {
  const refused = notBuilt('Electron apps')
  return { ...refused, details: { ...refused.details, app, target } }
}
