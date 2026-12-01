import type { BrowserContext, CDPSession, Page } from './library.ts'

// Lane G5, C-062: the picture of a Chromium page that is opening another document. Playwright's screenshot first asks
// the page for its layout, which the page being left does not answer until the next document is there; neither does a
// session to Chrome attached in that time. Measured on Linux with Chrome 158 while the server held the document: no
// answer in 4000 ms from either, for as long as it was held. Chrome's own capture of its view, through a session
// attached before, answered in 14 ms. So every Chromium page gets that session as it appears, before any navigation,
// and keeps it while it is open.

const held = new WeakMap<Page, Promise<CDPSession>>()

/** Attaches the session to Chrome that `page` is pictured through while it opens another document, once per page. */
export function holdChromeSession(context: BrowserContext, page: Page): Promise<CDPSession> {
  const holding =
    held.get(page) ??
    context.newCDPSession(page).catch((error: unknown) => {
      held.delete(page)
      throw error
    })
  held.set(page, holding)
  return holding
}

/** The session to Chrome `page` was given as it appeared, or undefined when it has none, as an Electron window has none. */
export function chromeSessionOf(page: Page): Promise<CDPSession> | undefined {
  return held.get(page)
}
