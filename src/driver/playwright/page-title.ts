import type { Page } from './library.ts'

// Playwright's `title()` answers `Loading <address>` when its read of `document.title` failed because the page was
// already on its way to the document at that address (playwright-core 1.65.1, `Frame._title`): a title the page never
// showed. A popup that sends itself on at once recorded it as its first title (popups on Windows).
const placeholder = /^Loading (\S+)$/

/**
 * The page's title as Playwright reads it, or the empty string for none, which is also what a read that raced the
 * page's move to another document gives.
 *
 * @example await pageTitle(page) // 'Tasks'
 */
export async function pageTitle(page: Pick<Page, 'title'>): Promise<string> {
  return withoutPlaceholder(await page.title())
}

/**
 * A title Playwright read, or the empty string when it is Playwright's own word for a page on its way elsewhere.
 *
 * @example withoutPlaceholder('Loading https://example.com/next') // ''
 * @example withoutPlaceholder('Loading your tasks') // 'Loading your tasks'
 */
export function withoutPlaceholder(title: string): string {
  const address = placeholder.exec(title)?.[1]
  return address !== undefined && URL.canParse(address) ? '' : title
}
