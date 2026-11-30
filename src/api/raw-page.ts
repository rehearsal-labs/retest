import type { Browser, Page as PlaywrightPage } from 'playwright'
import type { Failure } from '../protocol/failures.ts'
import type { RawEngine } from '../protocol/raw-access.ts'
import type { Playwright } from '../driver/playwright/library.ts'
import '../driver/playwright/dom-names.ts'
import { playwrightErrorText } from '../driver/playwright/errors.ts'
import { quietPlaywright } from '../driver/playwright/library.ts'
import { errorMessage } from '../protocol/failures.ts'

// Lane D9, the test's process side of raw Playwright access. The parent launched a browser for this test alone and shares
// it (`browser.bind()`, probe A5); this process joins it with Playwright's own `connect()` and takes the page Retest
// drives. Nothing here holds a secret: the parent types none in a raw test, and the browser started with none.

/** Playwright's own page, as `page.raw()` gives it, typed with Playwright's own declarations. */
export type { PlaywrightPage }

/** The browser this process joined and the app's page in it, or why it could not join. */
export type JoinedRaw = { readonly ok: true; readonly browser: Browser; readonly page: PlaywrightPage } | { readonly ok: false; readonly failure: Failure }

/**
 * Joins the browser the parent shared at `endpoint`, within `timeoutMs`, and takes the app's page: a raw test's browser
 * holds one context, the app's, whose first page is the page Retest drives. Playwright reads `DEBUG` and `PWDEBUG` as it
 * loads, so both are cleaned first, as in the parent.
 */
export async function joinRaw(endpoint: string, engine: RawEngine, timeoutMs: number): Promise<JoinedRaw> {
  quietPlaywright(process.env)
  let library: Playwright
  try {
    library = await import('playwright')
  } catch (error) {
    return { ok: false, failure: { class: 'setup_failed', message: `page.raw() needs the playwright package in the test's process, and it could not be loaded: ${errorMessage(error)}.` } }
  }
  let browser: Browser
  try {
    browser = await library[engine].connect(endpoint, { timeout: Math.max(1, timeoutMs) })
  } catch (error) {
    return { ok: false, failure: { class: 'setup_failed', message: `page.raw() could not join the browser Retest launched for this test: ${playwrightErrorText(error)}` } }
  }
  const page = browser.contexts()[0]?.pages()[0]
  if (page !== undefined) return { ok: true, browser, page }
  await leaveRaw(browser)
  return { ok: false, failure: { class: 'session_lost', message: "page.raw() found no page in the browser Retest launched for this test: the app's page is gone." } }
}

/**
 * Lets go of a browser this process joined: Playwright's `close()` on a joined browser ends only this process's
 * connection, and the browser and its pages go on for the parent, which ends them with the test.
 */
export async function leaveRaw(browser: Browser): Promise<void> {
  await browser.close().catch(() => undefined)
}
