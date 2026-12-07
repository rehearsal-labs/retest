import type { Page, PlaywrightFixtures } from '@rehearsal-labs/retest/playwright'

// Finders as `@rehearsal-labs/retest/playwright` types them for a Playwright test file. A table row by name type-checks,
// as a row by position, a cell by name and a role held in a variable do: the Playwright driver finds a row by its
// cells' text (D163), and Retest's own drivers refuse it by name when it runs.
export async function rows(page: Page, role: 'row' | 'cell'): Promise<void> {
  await page.getByRole('row').nth(2).getByRole('cell', { name: 'Grace Hopper' }).click()
  await page.getByTestId('team').getByRole('row', { exact: true }).first().click()
  await page.getByRole('columnheader', { name: 'Role' }).click()
  await page.getByRole(role, { name: 'Grace Hopper' }).click()
  page.getByRole('row', { name: 'Grace Hopper grace@example.com Editor 12' })
  page.getByTestId('team').getByRole('row', { name: /Grace/ })
}

// Part 4 of 0.7: the reads by selector and a locator's added reads, and the request fixture, which is the page's own.
export async function reads(page: Page, { request }: PlaywrightFixtures): Promise<void> {
  const heading: string = await page.textContent('h1', { timeout: 1000 })
  const hidden: boolean = await page.getByRole('status').isHidden()
  const texts: string[] = await page.getByRole('listitem').allInnerTexts()
  const status: number = (await request.get('/api/tasks')).status()
  await page.isVisible('#spinner', { strict: true }) // type-error TS2353 Object literal may only specify known properties, and 'strict' does not exist in type 'ReadOptions'.
  void [heading, hidden, texts, status]
}
