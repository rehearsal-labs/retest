import type { WebEngine } from '../../browser/contract.ts'
import type { BrowserContext, Page } from './library.ts'

// Lane B7, the font a Chromium page on macOS sets CSS `monospace` in. Headless Chrome as Playwright drives it takes
// `monospace` as Courier on macOS, where a person's Chrome in a window and Retest's own driver take it as Menlo, so a
// line set in it measures a pixel shorter (lane B5's measure, round 2, the same Chrome each way; no launch switch,
// viewport, locale or language changes it). The ruling: a person's Chrome is the measure. So every Chromium page on
// macOS is given Menlo as its fixed font, through Chrome's own protocol, the one call B5 measured to change it. The page's
// session to Chrome stays open with the page, since Chrome keeps the setting for as long as the session that made it.

/** Whether pages of `engine` on this system need their fixed font set: Chromium on macOS. */
export function needsFixedFont(engine: WebEngine, platform: NodeJS.Platform = process.platform): boolean {
  return engine === 'chromium' && platform === 'darwin'
}

/** Sets Menlo as the page's fixed font, the font CSS `monospace` names, as a person's Chrome on macOS has it. */
export async function giveFixedFont(context: BrowserContext, page: Page): Promise<void> {
  const session = await context.newCDPSession(page)
  await session.send('Page.setFontFamilies', { fontFamilies: { fixed: 'Menlo' } })
}
